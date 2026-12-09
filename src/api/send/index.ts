import { SendFailureReason } from "../../types/payjoin";
import { JSONRPCErrorCode, JSONRPCErrorException } from "json-rpc-2.0";
import { addJsonRpcMethod } from "..";
import logger from "../../lib/Log2File";
import { isValidAddress, isValidAmount, isValidBip21 } from "../../lib/validate";
import { IReqSend, IRespSend } from "../../types/api/send";
import { appendSendStatus, createSender, parseBip21, RetryableSendError } from "../../lib/payjoin";
import { config } from "../../config";
import { db } from "../../lib/db";
import { addressCallbackUrl } from "../callback";
import { lock, cnClient } from "../../lib/globals";
import { randomBytes } from "crypto";
import type { Send } from "@prisma/client";

function canRestartSend(send: Send | null): send is Send {
  if (!send?.cancelledTs) {
    return false;
  }

  const paymentState = [
    send.initializedTs,
    send.fallbackTs,
    send.confirmedTs,
    send.txid,
    send.session,
    send.fallbackTxHex,
    send.lockedInputs,
  ];

  return !paymentState.some(Boolean);
}

export function registerSendApi(): void {
  addJsonRpcMethod('send', send);
  addJsonRpcMethod('validateBip21', validateBip21);
  addJsonRpcMethod('cancelSend', cancelSend);
  addJsonRpcMethod('getSend', getSend);
}

export function validateBip21(params: { bip21: string }): { isvalid: boolean, bip21: string, reason?: string } {
  const bip21 = params?.bip21;

  try {
    const { expiry } = parseBip21(bip21);

    if (expiry && expiry < new Date()) {
      return { isvalid: false, bip21, reason: 'bip21 has already expired' };
    }

    return { isvalid: true, bip21 };
  } catch {
    return { isvalid: false, bip21, reason: 'Unsupported bip21' };
  }
}

export async function send(params: IReqSend): Promise<IRespSend> {
  logger.info(send, params);

  if (!isValidBip21(params.bip21)) {
    throw new JSONRPCErrorException('Unsupported bip21', JSONRPCErrorCode.InvalidParams);
  }

  try {
    const { pjUri, amount, address, expiry } = parseBip21(params.bip21);

    logger.debug('amount:', amount);
    logger.debug('address:', address);
    logger.debug('expiry:', expiry);

    // A payjoin send requires a concrete amount: it's the value of the funded
    // PSBT output. parseBip21 defaults a missing amount to 0, which would create
    // a zero-value output, so reject anything without a positive amount.
    if (!isValidAmount(amount)) {
      throw new JSONRPCErrorException(
        'bip21 must specify an amount',
        JSONRPCErrorCode.InvalidParams
      );
    }

    const previous = await db.send.findUnique({ where: { bip21: params.bip21 } });
    const expired = expiry.getTime() <= Date.now();
    if (expired && !previous) {
      throw new JSONRPCErrorException('bip21 has already expired', JSONRPCErrorCode.InvalidParams);
    }
    if (!expired && !(await isValidAddress(address))) {
      throw new JSONRPCErrorException('Invalid address', JSONRPCErrorCode.InvalidParams);
    }

    const data = {
      bip21: params.bip21,
      amount,
      address,
      callbackUrl: params.callbackUrl,
      callbackToken: randomBytes(32).toString("hex"),
      expiryTs: expiry,
    }

    // BIP21 is unique. Reuse only a cancelled, entirely unfunded initialization.
    let sendRecord = previous ?? await db.send.create({ data });

    await lock.acquire([sendRecord.id.toString(), address], async () => {
      if (previous) {
        const current = await db.send.findUnique({ where: { id: sendRecord.id } });
        if (expiry.getTime() <= Date.now() || (current?.expiryTs && current.expiryTs.getTime() <= Date.now())) {
          throw new JSONRPCErrorException(
            'bip21 has already expired',
            JSONRPCErrorCode.InvalidParams,
            canRestartSend(current) ? { reason: SendFailureReason.ExpiredUnfunded, sendId: current.id } : undefined,
          );
        }

        if (!canRestartSend(current)) {
          throw new JSONRPCErrorException('Existing send cannot be restarted', JSONRPCErrorCode.InvalidRequest);
        }

        sendRecord = await db.send.update({
          where: { id: current.id },
          data: { ...data, cancelledTs: null, createdTs: new Date() },
        });
      }

      try {
        const { psbt } = await createSender({ id: sendRecord.id, pjUri, amount, address });
        logger.debug('psbt:', psbt);

        const watchUrl = addressCallbackUrl('send', address, sendRecord.callbackToken!);
        const watch = await cnClient.watch({
          address,
          unconfirmedCallbackURL: watchUrl,
          confirmedCallbackURL: watchUrl,
        });
        if (watch.error || !watch.result) throw new Error('Failed to watch send address');

        sendRecord = await db.send.update({
          where: { id: sendRecord.id }, data: { initializedTs: new Date() },
        });
      } catch (e) {
        // Cancel under the session lock, before a worker can use this row.
        await db.send.updateMany({
          where: { id: sendRecord.id }, data: { cancelledTs: new Date() },
        }).catch(cleanupError => logger.error(send, 'Failed to cancel incomplete send:', cleanupError));
        if (e instanceof RetryableSendError) {
          const cancelled = await db.send.findUnique({ where: { id: sendRecord.id } });
          if (canRestartSend(cancelled)) {
            throw new JSONRPCErrorException(e.message, JSONRPCErrorCode.InternalError, {
              sendId: sendRecord.id,
              retryable: true,
              stage: e.stage,
              reason: e.reason,
              upstreamError: e.upstreamError,
            });
          }
        }

        throw e;
      }
    });

    return appendSendStatus(sendRecord);
  } catch (e) {
    if (e instanceof JSONRPCErrorException) {
      throw e;
    } else {
      logger.error(send, 'Failed to send:', e);
      throw new JSONRPCErrorException('Failed to send', JSONRPCErrorCode.InternalError, e);
    }
  }
}

async function cancelSend(params: { id: number }): Promise<{ id: number }> {
  logger.info(cancelSend, params);

  return new Promise((resolve, reject) => {
    lock.acquire(params.id.toString(), async () => {
      try {
        const { id } = params;

        const send = await db.send.findUnique({ where: { id } });

        if (!send) {
          throw new JSONRPCErrorException('Send session not found', JSONRPCErrorCode.InvalidParams);
        }
        if (send.confirmedTs) {
          throw new JSONRPCErrorException('Cannot cancel a confirmed send session', JSONRPCErrorCode.InvalidParams);
        }
        if (send.txid) {
          throw new JSONRPCErrorException('Cannot cancel a completed (unconfirmed) send session', JSONRPCErrorCode.InvalidParams);
        }
        if (send.expiryTs && send.expiryTs < new Date()) {
          throw new JSONRPCErrorException('Cannot cancel an expired send session', JSONRPCErrorCode.InvalidParams);
        }
        if (send.cancelledTs) {
          throw new JSONRPCErrorException('Send session already cancelled', JSONRPCErrorCode.InvalidParams);
        }

        const result = await db.send.update({
          data: {
            cancelledTs: new Date(),
          },
          where: { id } 
        });

        if (!result) {
          throw new JSONRPCErrorException('Failed to cancel send session', JSONRPCErrorCode.InternalError);
        }

        // stop watching the address
        const watchUrl = addressCallbackUrl('send', send.address!, send.callbackToken);
        await cnClient.unwatch({
          address: send.address!,
          unconfirmedCallbackURL: watchUrl,
          confirmedCallbackURL: watchUrl,
        });

        return { id };
      } catch (e) {
        if (e instanceof JSONRPCErrorException) throw e;
        logger.error(cancelSend, 'Failed to cancel send:', e);
        throw new JSONRPCErrorException('Failed to cancel send', JSONRPCErrorCode.InternalError);
      }
    })
    .then(resolve)
    .catch(reject);
  });
}

async function getSend(params: { id: number }): Promise<{ id: number }> {
  logger.info(getSend, params);

  try {
    const send = await db.send.findUnique({ where: { id: params.id } });
    if (!send) {
      throw new JSONRPCErrorException('Send session not found', JSONRPCErrorCode.InvalidParams);
    }
    return appendSendStatus(send);
  } catch (e) {
    logger.error(getSend, 'Failed to get send:', e);
    throw new JSONRPCErrorException('Failed to get send', JSONRPCErrorCode.InternalError);
  }
}
