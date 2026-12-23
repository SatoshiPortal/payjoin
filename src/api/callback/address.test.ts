import { handleAddressCallback, retryAddressCallbacks } from './address';
import { Prisma, Receive } from '@prisma/client';
import Utils from '../../lib/Utils';

// ---------------------------------------------------------------------------
// Module mocks
// ---------------------------------------------------------------------------

jest.mock('payjoin', () => ({
  payjoin: {},
}));

jest.mock('../../lib/globals', () => ({
  cnClient: {
    getTransaction: jest.fn(),
    decodeRawTransaction: jest.fn(),
    listUnspent: jest.fn(),
    unwatch: jest.fn(),
  },
  lock: { acquire: jest.fn((_key: unknown, fn: () => unknown) => fn()) },
}));

jest.mock('../../lib/db', () => ({
  db: {
    receive: {
      findMany: jest.fn(),
      findUnique: jest.fn(),
      findFirst: jest.fn(),
      update: jest.fn(),
      count: jest.fn(),
    },
    send: {
      findMany: jest.fn(),
      findUnique: jest.fn(),
      findFirst: jest.fn(),
      update: jest.fn(),
      count: jest.fn(),
    },
  },
}));

jest.mock('../../lib/Log2File', () => ({
  __esModule: true,
  default: {
    silly: jest.fn(), trace: jest.fn(), debug: jest.fn(),
    info: jest.fn(), warn: jest.fn(), error: jest.fn(), fatal: jest.fn(),
  },
}));

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { cnClient } = require('../../lib/globals');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { db }       = require('../../lib/db');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const logger       = require('../../lib/Log2File').default;

const RECEIVE_ADDRESS  = 'bc1qreceiveaddresspaidbysenderrr';
const GUESSED_TXID      = 'aaaa1111aaaa1111aaaa1111aaaa1111aaaa1111aaaa1111aaaa1111aaaa1111';
const REAL_TXID          = 'bbbb2222bbbb2222bbbb2222bbbb2222bbbb2222bbbb2222bbbb2222bbbb2222';
const ORDINARY_TXID      = 'dddd4444dddd4444dddd4444dddd4444dddd4444dddd4444dddd4444dddd4444';
const RESERVED_TXID     = 'cccc3333cccc3333cccc3333cccc3333cccc3333cccc3333cccc3333cccc3333';
const RESERVED_VOUT     = 1;
const CALLBACK_URL       = 'https://example.com/callback';
const CALLBACK_TOKEN     = 'callback-token';

function makeReceiveRow(overrides: Partial<Receive> = {}): Receive {
  return {
    id: 1,
    bip21: `bitcoin:${RECEIVE_ADDRESS}?amount=0.001&pj=https://example.com`,
    address: RECEIVE_ADDRESS,
    amount: 100_000n,
    receiverInAmount: 150_000n,
    receiverOutAmount: 250_000n,
    senderInAmount: 122_563n,
    senderOutAmount: 20_477n,
    txInputs: null,
    txOutputs: null,
    proposalSnapshot: null,
    txid: GUESSED_TXID,
    fee: 2_381n,
    receiverFee: 0n,
    fallbackTxHex: null,
    fallbackAbandonedTs: null,
    reservedInputTxid: null,
    reservedInputVout: null,
    callbackUrl: CALLBACK_URL,
    callbackToken: CALLBACK_TOKEN,
    calledBackTs: null,
    expiryTs: null,
    cancelledTs: null,
    session: null,
    ohttpRelay: null,
    firstSeenTs: null,
    fallbackTs: null,
    nonPayjoinTs: null,
    confirmedTs: null,
    failedTs: null,
    failedReason: null,
    createdTs: new Date(),
    updatedTs: new Date(),
    ...overrides,
  };
}

function webhookData(overrides: Record<string, unknown> = {}) {
  return {
    address: RECEIVE_ADDRESS,
    txid: REAL_TXID,
    sent_amount: 0.0024943,
    fees: 0.00002381,
    confirmations: 0,
    ...overrides,
  };
}

beforeEach(() => {
  jest.clearAllMocks();
  cnClient.decodeRawTransaction.mockResolvedValue({});
  jest.spyOn(Utils, 'post').mockResolvedValue({ status: 200 });
  cnClient.getTransaction.mockImplementation(async (txid: string) => ({
    result: {
      txid,
      confirmations: 0,
      vout: [{ value: 0.0024943, scriptPubKey: { address: RECEIVE_ADDRESS } }],
    },
  }));
});

describe('handleAddressCallback — receive, txid mismatch classification', () => {

  it('rejects an incorrect token before looking up the transaction or changing state', async () => {
    db.receive.findFirst.mockResolvedValue(null);
    db.receive.count.mockResolvedValue(1);

    await handleAddressCallback(webhookData(), 'receive', 'wrong-token');

    expect(db.receive.findFirst).toHaveBeenCalledWith({
      where: { address: RECEIVE_ADDRESS, confirmedTs: null, callbackToken: 'wrong-token' },
    });
    expect(cnClient.getTransaction).not.toHaveBeenCalled();
    expect(db.receive.update).not.toHaveBeenCalled();
    expect(Utils.post).not.toHaveBeenCalled();
  });

  // A bad capability must stay separable from "nothing to apply this to", or the only
  // signal that someone is probing the callback route drowns in routine noise.
  it('warns about an invalid token when a pending session exists for the address', async () => {
    db.receive.findFirst.mockResolvedValue(null);
    db.receive.count.mockResolvedValue(1);

    await handleAddressCallback(webhookData(), 'receive', 'wrong-token');

    expect(db.receive.count).toHaveBeenCalledWith({
      where: { address: RECEIVE_ADDRESS, confirmedTs: null },
    });
    expect(logger.warn).toHaveBeenCalledWith(
      expect.any(Function),
      `invalid callback token for receive address: ${RECEIVE_ADDRESS}`,
    );
  });

  it('does not warn when there is simply no pending session for the address', async () => {
    db.receive.findFirst.mockResolvedValue(null);
    db.receive.count.mockResolvedValue(0);

    await handleAddressCallback(webhookData(), 'receive', CALLBACK_TOKEN);

    expect(logger.warn).not.toHaveBeenCalled();
    expect(logger.info).toHaveBeenCalledWith(
      expect.any(Function),
      `no pending payjoin receive for address: ${RECEIVE_ADDRESS}`,
    );
  });

  // Prisma drops an `undefined` filter instead of matching null, so an address-less body
  // would otherwise select an arbitrary pending session.
  it('rejects a callback whose body carries no address, without querying at all', async () => {
    await handleAddressCallback({ txid: REAL_TXID, confirmations: 1 }, 'receive', CALLBACK_TOKEN);

    expect(db.receive.findFirst).not.toHaveBeenCalled();
    expect(db.receive.count).not.toHaveBeenCalled();
    expect(cnClient.getTransaction).not.toHaveBeenCalled();
    expect(db.receive.update).not.toHaveBeenCalled();
    expect(Utils.post).not.toHaveBeenCalled();
  });

  it('accepts a tokenless pre-migration session only while it is unexpired', async () => {
    const row = makeReceiveRow({ callbackToken: null, expiryTs: new Date(Date.now() + 60_000) });
    db.receive.findFirst.mockResolvedValue(row);
    db.receive.update.mockResolvedValue({ ...row, txid: REAL_TXID });

    await handleAddressCallback(webhookData(), 'receive');

    expect(db.receive.findFirst).toHaveBeenCalledWith({
      where: { address: RECEIVE_ADDRESS, confirmedTs: null, callbackToken: null },
    });
    expect(cnClient.getTransaction).toHaveBeenCalledWith(REAL_TXID);
    expect(db.receive.update).toHaveBeenCalled();
  });

  it('rejects an expired tokenless pre-migration session', async () => {
    db.receive.findFirst.mockResolvedValue(
      makeReceiveRow({ callbackToken: null, expiryTs: new Date(Date.now() - 1) }),
    );

    await handleAddressCallback(webhookData(), 'receive');

    expect(cnClient.getTransaction).not.toHaveBeenCalled();
    expect(db.receive.update).not.toHaveBeenCalled();
  });

  it('accepts an expired tokenless receive session awaiting its fallback outcome', async () => {
    const row = makeReceiveRow({
      callbackToken: null,
      expiryTs: new Date(Date.now() - 1),
      fallbackTxHex: 'deadbeef',
      txid: REAL_TXID,
    });
    db.receive.findFirst.mockResolvedValue(row);
    db.receive.update.mockResolvedValue({ ...row });

    await handleAddressCallback(webhookData({ txid: REAL_TXID }), 'receive');

    expect(cnClient.getTransaction).toHaveBeenCalledWith(REAL_TXID);
    expect(db.receive.update).toHaveBeenCalled();
  });

  it('does not reopen an expired cancelled tokenless fallback session', async () => {
    db.receive.findFirst.mockResolvedValue(makeReceiveRow({
      callbackToken: null,
      expiryTs: new Date(Date.now() - 1),
      fallbackTxHex: 'deadbeef',
      cancelledTs: new Date(),
    }));

    await handleAddressCallback(webhookData(), 'receive');

    expect(cnClient.getTransaction).not.toHaveBeenCalled();
    expect(db.receive.update).not.toHaveBeenCalled();
  });

  it('rejects a transaction that pays the session address nothing (the forgery case)', async () => {
    db.receive.findFirst.mockResolvedValue(makeReceiveRow());
    cnClient.getTransaction.mockResolvedValue({
      result: {
        txid: REAL_TXID,
        confirmations: 6,
        vout: [{ value: 5, scriptPubKey: { address: 'bc1qsomeoneelsesaddress' } }],
      },
    });

    await handleAddressCallback(webhookData({ confirmations: 6 }), 'receive', CALLBACK_TOKEN);

    expect(db.receive.update).not.toHaveBeenCalled();
    expect(Utils.post).not.toHaveBeenCalled();
  });

  // An underpayment is a real payment the operator accepts; dropping the callback
  // would leave money on-chain with no record and no notification downstream.
  it('records and reports an underpaying transaction using the Cyphernode-derived amount', async () => {
    const row = makeReceiveRow();  // invoiced 100_000 sats
    db.receive.findFirst.mockResolvedValue(row);
    db.receive.update.mockResolvedValue({ ...row, amount: 50_000n, txid: REAL_TXID, nonPayjoinTs: new Date() });
    cnClient.getTransaction.mockResolvedValue({
      result: {
        txid: REAL_TXID,
        confirmations: 0,
        vout: [{ value: 0.0005, scriptPubKey: { address: RECEIVE_ADDRESS } }],
      },
    });

    await handleAddressCallback(webhookData({ sent_amount: 0.0005 }), 'receive', CALLBACK_TOKEN);

    expect(db.receive.update).toHaveBeenCalledWith({
      where: { id: row.id },
      data: expect.objectContaining({ amount: 50_000n, txid: REAL_TXID, nonPayjoinTs: expect.any(Date) }),
    });
    expect(Utils.post).toHaveBeenCalled();
  });

  // Rejecting here would strand the session: callbacks are acked with 200 before
  // handling, so cyphernode never retries a dropped one.
  it('accepts a confirmation claim higher than Cyphernode reports but does not confirm', async () => {
    const row = makeReceiveRow({ txid: REAL_TXID });
    db.receive.findFirst.mockResolvedValue(row);
    db.receive.update.mockResolvedValue({ ...row });
    cnClient.getTransaction.mockResolvedValue({
      result: {
        txid: REAL_TXID,
        confirmations: 0,
        vout: [{ value: 0.002, scriptPubKey: { address: RECEIVE_ADDRESS } }],
      },
    });

    await handleAddressCallback(webhookData({ confirmations: 1 }), 'receive', CALLBACK_TOKEN);

    expect(db.receive.update).toHaveBeenCalled();
    expect(db.receive.update.mock.calls[0][0].data).not.toHaveProperty('confirmedTs');
  });

  it('confirms from the Cyphernode count even when the callback claims fewer confirmations', async () => {
    const row = makeReceiveRow({ txid: REAL_TXID });
    db.receive.findFirst.mockResolvedValue(row);
    db.receive.update.mockResolvedValue({ ...row, confirmedTs: new Date() });
    cnClient.getTransaction.mockResolvedValue({
      result: {
        txid: REAL_TXID,
        confirmations: 3,
        vout: [{ value: 0.002, scriptPubKey: { address: RECEIVE_ADDRESS } }],
      },
    });

    await handleAddressCallback(webhookData({ confirmations: 0 }), 'receive', CALLBACK_TOKEN);

    expect(db.receive.update.mock.calls[0][0].data).toHaveProperty('confirmedTs');
  });

  it('never sends the callback token to the webhook endpoint', async () => {
    const row = makeReceiveRow({ txid: REAL_TXID });
    db.receive.findFirst.mockResolvedValue(row);
    db.receive.update.mockResolvedValue({ ...row });

    await handleAddressCallback(webhookData({ txid: REAL_TXID }), 'receive', CALLBACK_TOKEN);

    expect(Utils.post).toHaveBeenCalled();
    const postData = (Utils.post as jest.Mock).mock.calls[0][1];
    expect(postData).not.toHaveProperty('callbackToken');
    expect(JSON.stringify(postData)).not.toContain(CALLBACK_TOKEN);
  });

  it('keeps the callback fee update for a verified zero-conf transaction', async () => {
    const row = makeReceiveRow({ txid: REAL_TXID });
    db.receive.findFirst.mockResolvedValue(row);
    db.receive.update.mockResolvedValue({ ...row, firstSeenTs: new Date() });

    await handleAddressCallback(webhookData({ fees: 0.00001234 }), 'receive', CALLBACK_TOKEN);

    expect(db.receive.update).toHaveBeenCalledWith({
      where: { id: row.id },
      data: expect.objectContaining({
        fee: Utils.btcToSats(0.00001234),
        firstSeenTs: expect.any(Date),
      }),
    });
    expect(db.receive.update.mock.calls[0][0].data).not.toHaveProperty('confirmedTs');
    expect(Utils.post).toHaveBeenCalled();
  });

  it.each(['fallbackTs', 'nonPayjoinTs'])('clears stale proposal details when the txid matches and %s is set', async (status) => {
    const row = makeReceiveRow({
      txid: REAL_TXID, [status]: new Date(), fee: 1500n, receiverFee: 475n,
      senderInAmount: 2000000n, senderOutAmount: 1739012n,
      receiverInAmount: 10000000n, receiverOutAmount: 10259525n,
      txInputs: [{ txid: GUESSED_TXID }], txOutputs: [{ value: 10259525 }],
    });
    db.receive.findFirst.mockResolvedValue(row);
    db.receive.update.mockResolvedValue(row);

    await handleAddressCallback(webhookData({ fees: 0.00000987 }), 'receive', CALLBACK_TOKEN);

    expect(db.receive.update.mock.calls[0][0].data).toEqual(expect.objectContaining({
      fee: 987n, receiverFee: 0n,
      senderInAmount: null, senderOutAmount: null,
      receiverInAmount: 0n, receiverOutAmount: 0n,
      txInputs: Prisma.DbNull, txOutputs: Prisma.DbNull,
    }));
  });

  it('takes the normal update path without checking listUnspent when the txid already matches', async () => {
    const row = makeReceiveRow({ txid: REAL_TXID, reservedInputTxid: RESERVED_TXID, reservedInputVout: RESERVED_VOUT });
    db.receive.findFirst.mockResolvedValue(row);
    db.receive.update.mockResolvedValue({ ...row });

    await handleAddressCallback(webhookData({ txid: REAL_TXID }), 'receive', CALLBACK_TOKEN);

    expect(cnClient.listUnspent).not.toHaveBeenCalled();
    expect(db.receive.update).toHaveBeenCalledWith({
      where: { id: row.id },
      data: expect.objectContaining({ txid: REAL_TXID }),
    });
    // the normal path never touches amount/receiverInAmount/nonPayjoinTs
    const data = db.receive.update.mock.calls[0][0].data;
    expect(data).not.toHaveProperty('amount');
    expect(data).not.toHaveProperty('receiverInAmount');
    expect(data).not.toHaveProperty('nonPayjoinTs');
  });

  it('classifies a mismatch as OUR payjoin when the reserved input has been spent (the P2SH-P2WPKH bug)', async () => {
    const row = makeReceiveRow({ txid: GUESSED_TXID, reservedInputTxid: RESERVED_TXID, reservedInputVout: RESERVED_VOUT });
    db.receive.findFirst.mockResolvedValue(row);
    db.receive.update.mockResolvedValue({ ...row, txid: REAL_TXID });
    cnClient.getTransaction.mockResolvedValue({ result: {
      txid: REAL_TXID, confirmations: 0,
      vin: [{ txid: RESERVED_TXID, vout: RESERVED_VOUT }],
      vout: [{ value: 0.0024943, scriptPubKey: { address: RECEIVE_ADDRESS } }],
    } });

    await handleAddressCallback(webhookData({ txid: REAL_TXID }), 'receive', CALLBACK_TOKEN);

    expect(db.receive.update).toHaveBeenCalledWith({
      where: { id: row.id },
      data: expect.objectContaining({ txid: REAL_TXID }),
    });
    const data = db.receive.update.mock.calls[0][0].data;
    // must NOT be misclassified as non-payjoin: amount/receiverIn/OutAmount stay untouched,
    // nonPayjoinTs never gets stamped
    expect(data).not.toHaveProperty('amount');
    expect(data).not.toHaveProperty('receiverInAmount');
    expect(data).not.toHaveProperty('receiverOutAmount');
    expect(data).not.toHaveProperty('nonPayjoinTs');
  });

  it.each([
    ['ordinary first', true, 200_000n],
    ['Payjoin first', false, 10_000n],
  ] as const)('restores confirmed Payjoin accounting after %s', async (_label, ordinaryFirst, ordinaryAmount) => {
    const snapshot = {
      amount: '100000', fee: '277', receiverFee: '68',
      receiverInAmount: '120000', receiverOutAmount: '219932',
      senderInAmount: '1100000', senderOutAmount: '999791',
      txInputs: [{ ownedBy: 'receiver', amount: '120000' }],
      txOutputs: [{ ownedBy: 'receiver', amount: '219932' }],
    };
    let row = makeReceiveRow({
      reservedInputTxid: RESERVED_TXID, reservedInputVout: RESERVED_VOUT,
      session: '["PostedPayjoinProposal"]',
      proposalSnapshot: snapshot,
      receiverInAmount: 120_000n, receiverOutAmount: 219_932n,
      receiverFee: 68n, txInputs: snapshot.txInputs, txOutputs: snapshot.txOutputs,
    });
    let payjoinConfirmations = 0;
    db.receive.findFirst.mockImplementation(async () => row);
    db.receive.update.mockImplementation(async ({ data }: any) => (row = { ...row, ...data }));
    cnClient.getTransaction.mockImplementation(async (txid: string) => ({ result: {
      txid, confirmations: txid === REAL_TXID ? payjoinConfirmations : 0,
      vin: [{ txid: txid === REAL_TXID ? RESERVED_TXID : GUESSED_TXID,
        vout: txid === REAL_TXID ? RESERVED_VOUT : 0 }],
      vout: [{ value: txid === REAL_TXID ? 0.00219932 : Number(ordinaryAmount) / 1e8,
        scriptPubKey: { address: RECEIVE_ADDRESS } }],
    } }));

    const ordinary = () => handleAddressCallback(webhookData({ txid: ORDINARY_TXID }), 'receive', CALLBACK_TOKEN);
    const payjoin = () => handleAddressCallback(webhookData({ txid: REAL_TXID }), 'receive', CALLBACK_TOKEN);
    if (ordinaryFirst) await ordinary();
    await payjoin();
    if (!ordinaryFirst) await ordinary();
    expect(Utils.post).toHaveBeenCalledWith(CALLBACK_URL, expect.objectContaining({
      status: 'non-payjoin', amount: String(ordinaryAmount), txid: ORDINARY_TXID,
    }));
    expect(row.amount).toBe(ordinaryFirst ? 100_000n : ordinaryAmount);

    payjoinConfirmations = 1;
    await payjoin();

    expect(row).toMatchObject({
      txid: REAL_TXID, amount: 100_000n, nonPayjoinTs: null,
      confirmedTs: expect.any(Date), receiverFee: 68n,
      receiverInAmount: 120_000n, receiverOutAmount: 219_932n,
      txInputs: snapshot.txInputs, txOutputs: snapshot.txOutputs,
    });
    const confirmedWebhook = (Utils.post as jest.Mock).mock.calls.at(-1)[1];
    expect(confirmedWebhook).toMatchObject({ status: 'confirmed', txid: REAL_TXID, amount: '100000' });
    expect(confirmedWebhook).not.toHaveProperty('proposalSnapshot');
  });

  it('restores a Payjoin that replaces an unconfirmed fallback', async () => {
    const row = makeReceiveRow({
      txid: ORDINARY_TXID, amount: 50_000n, fallbackTs: new Date(),
      reservedInputTxid: RESERVED_TXID, reservedInputVout: RESERVED_VOUT,
      proposalSnapshot: {
        amount: '100000', fee: '277', receiverFee: '68',
        receiverInAmount: '120000', receiverOutAmount: '219932',
        senderInAmount: '1100000', senderOutAmount: '999791',
        txInputs: [], txOutputs: [],
      },
    });
    db.receive.findFirst.mockResolvedValue(row);
    db.receive.update.mockImplementation(async ({ data }: any) => ({ ...row, ...data }));
    cnClient.getTransaction.mockResolvedValue({ result: {
      txid: REAL_TXID, confirmations: 1,
      vin: [{ txid: RESERVED_TXID, vout: RESERVED_VOUT }],
      vout: [{ value: 0.00219932, scriptPubKey: { address: RECEIVE_ADDRESS } }],
    } });

    await handleAddressCallback(webhookData(), 'receive', CALLBACK_TOKEN);

    expect(db.receive.update.mock.calls[0][0].data).toMatchObject({
      amount: 100_000n, fallbackTs: null, confirmedTs: expect.any(Date), receiverFee: 68n,
    });
  });

  it('does not confirm a stale amount when an older proposal has no snapshot', async () => {
    const row = makeReceiveRow({
      txid: ORDINARY_TXID, amount: 200_000n, nonPayjoinTs: new Date(),
      reservedInputTxid: RESERVED_TXID, reservedInputVout: RESERVED_VOUT,
    });
    db.receive.findFirst.mockResolvedValue(row);
    cnClient.getTransaction.mockResolvedValue({ result: {
      txid: REAL_TXID, confirmations: 1,
      vin: [{ txid: RESERVED_TXID, vout: RESERVED_VOUT }],
      vout: [{ value: 0.00219932, scriptPubKey: { address: RECEIVE_ADDRESS } }],
    } });

    await handleAddressCallback(webhookData(), 'receive', CALLBACK_TOKEN);

    expect(db.receive.update).not.toHaveBeenCalled();
    expect(Utils.post).not.toHaveBeenCalled();
  });

  it('does not classify a competing payment if the transaction inputs are unavailable', async () => {
    const row = makeReceiveRow({ reservedInputTxid: RESERVED_TXID, reservedInputVout: RESERVED_VOUT });
    db.receive.findFirst.mockResolvedValue(row);
    cnClient.getTransaction.mockResolvedValue({ result: {
      txid: REAL_TXID, confirmations: 1,
      vout: [{ value: 0.002, scriptPubKey: { address: RECEIVE_ADDRESS } }],
    } });

    await handleAddressCallback(webhookData(), 'receive', CALLBACK_TOKEN);

    expect(db.receive.update).not.toHaveBeenCalled();
    expect(Utils.post).not.toHaveBeenCalled();
  });

  it('does not restore proposal accounting for a different receiver output', async () => {
    const row = makeReceiveRow({
      txid: ORDINARY_TXID, amount: 200_000n, nonPayjoinTs: new Date(),
      reservedInputTxid: RESERVED_TXID, reservedInputVout: RESERVED_VOUT,
      proposalSnapshot: {
        amount: '100000', fee: '277', receiverFee: '68',
        receiverInAmount: '120000', receiverOutAmount: '219932',
        senderInAmount: '1100000', senderOutAmount: '999791',
        txInputs: [], txOutputs: [],
      },
    });
    db.receive.findFirst.mockResolvedValue(row);
    cnClient.getTransaction.mockResolvedValue({ result: {
      txid: REAL_TXID, confirmations: 1,
      vin: [{ txid: RESERVED_TXID, vout: RESERVED_VOUT }],
      vout: [{ value: 0.00219931, scriptPubKey: { address: RECEIVE_ADDRESS } }],
    } });

    await handleAddressCallback(webhookData(), 'receive', CALLBACK_TOKEN);

    expect(db.receive.update).not.toHaveBeenCalled();
    expect(Utils.post).not.toHaveBeenCalled();
  });

  it('classifies a mismatch as a genuine non-payjoin transaction when the reserved input is still unspent', async () => {
    const row = makeReceiveRow({ txid: GUESSED_TXID, reservedInputTxid: RESERVED_TXID, reservedInputVout: RESERVED_VOUT });
    db.receive.findFirst.mockResolvedValue(row);
    db.receive.update.mockResolvedValue({ ...row, txid: REAL_TXID, nonPayjoinTs: new Date() });
    // The real transaction spends a sender input, not our locked receiver coin.
    cnClient.getTransaction.mockResolvedValue({ result: {
      txid: REAL_TXID, confirmations: 0,
      vin: [{ txid: GUESSED_TXID, vout: 0 }],
      vout: [{ value: 0.0024943, scriptPubKey: { address: RECEIVE_ADDRESS } }],
    } });

    await handleAddressCallback(webhookData({ txid: REAL_TXID, sent_amount: 0.00012345 }), 'receive', CALLBACK_TOKEN);

    expect(db.receive.update).toHaveBeenCalledWith({
      where: { id: row.id },
      data: {
        amount: Utils.btcToSats(0.0024943),
        calledBackTs: null,
        firstSeenTs: expect.any(Date),
        receiverFee: 0n,
        receiverInAmount: 0n,
        receiverOutAmount: 0n,
        senderInAmount: null,
        senderOutAmount: null,
        txInputs: Prisma.DbNull,
        txOutputs: Prisma.DbNull,
        fee: 2381n,
        txid: REAL_TXID,
        nonPayjoinTs: expect.any(Date),
      },
    });
  });

  it('reports a confirmed 546-sat payment as 546 sats despite a reserved receiver input', async () => {
    const row = makeReceiveRow({
      amount: 100_000_000n,
      receiverInAmount: 100_000_000n,
      receiverOutAmount: 200_000_000n,
      reservedInputTxid: RESERVED_TXID,
      reservedInputVout: RESERVED_VOUT,
    });
    db.receive.findFirst.mockResolvedValue(row);
    db.receive.update.mockImplementation(async ({ data }: any) => ({ ...row, ...data }));
    cnClient.getTransaction.mockResolvedValue({ result: {
      txid: REAL_TXID, confirmations: 1,
      vin: [{ txid: GUESSED_TXID, vout: 0 }],
      vout: [{ value: 0.00000546, scriptPubKey: { address: RECEIVE_ADDRESS } }],
    } });

    await handleAddressCallback(webhookData({ confirmations: 1 }), 'receive', CALLBACK_TOKEN);

    expect(db.receive.update.mock.calls[0][0].data).toMatchObject({
      amount: 546n,
      confirmedTs: expect.any(Date),
      nonPayjoinTs: expect.any(Date),
    });
    expect(Utils.post).toHaveBeenCalledWith(CALLBACK_URL, expect.objectContaining({
      status: 'confirmed', amount: '546', txid: REAL_TXID,
    }));
  });

  it('classifies a mismatch as a genuine non-payjoin transaction when the session never reserved a receiver input', async () => {
    // no receiver-input contribution at all -> can never be "our payjoin under a wrong txid"
    const row = makeReceiveRow({ txid: GUESSED_TXID, reservedInputTxid: null, reservedInputVout: null });
    db.receive.findFirst.mockResolvedValue(row);
    db.receive.update.mockResolvedValue({ ...row, txid: REAL_TXID, nonPayjoinTs: new Date() });

    await handleAddressCallback(webhookData({ txid: REAL_TXID }), 'receive', CALLBACK_TOKEN);

    // no receiver input was ever reserved, so there's nothing to check on-chain for
    expect(cnClient.listUnspent).not.toHaveBeenCalled();
    const data = db.receive.update.mock.calls[0][0].data;
    expect(data.nonPayjoinTs).toBeInstanceOf(Date);
    expect(data.receiverInAmount).toBe(0n);
    expect(data.receiverOutAmount).toBe(0n);
  });

  it.each([false, true])('confirms a newly classified receive and closes its watch (fallback: %s)', async fallback => {
    const row = makeReceiveRow({ fallbackTs: fallback ? new Date() : null });
    db.receive.findFirst.mockResolvedValue(row);
    db.receive.update.mockImplementation(async ({ data }: any) => ({ ...row, ...data }));
    cnClient.getTransaction.mockResolvedValue({ result: {
      txid: REAL_TXID, confirmations: 1,
      vout: [{ value: 0.001, scriptPubKey: { address: RECEIVE_ADDRESS } }],
    } });

    await handleAddressCallback(webhookData({ confirmations: 1 }), 'receive', CALLBACK_TOKEN);

    expect(db.receive.update.mock.calls[0][0].data).toMatchObject({
      txid: REAL_TXID, confirmedTs: expect.any(Date),
    });
    expect(Utils.post).toHaveBeenCalledWith(CALLBACK_URL, expect.objectContaining({
      txid: REAL_TXID, status: 'confirmed',
      ...(fallback ? { fallbackTs: expect.anything() } : { nonPayjoinTs: expect.anything() }),
    }));
    expect(cnClient.unwatch).toHaveBeenCalledTimes(1);
  });

  it('still takes the fallback-tx path when fallbackTs is set, unaffected by the reserved-input check', async () => {
    const row = makeReceiveRow({
      txid: GUESSED_TXID,
      fallbackTs: new Date(),
      reservedInputTxid: RESERVED_TXID,
      reservedInputVout: RESERVED_VOUT,
    });
    db.receive.findFirst.mockResolvedValue(row);
    db.receive.update.mockResolvedValue({ ...row, txid: REAL_TXID });
    // a real fallback broadcast never spends the receiver's reserved contribution coin
    cnClient.getTransaction.mockResolvedValue({ result: {
      txid: REAL_TXID, confirmations: 0,
      vin: [{ txid: GUESSED_TXID, vout: 0 }],
      vout: [{ value: 0.0024943, scriptPubKey: { address: RECEIVE_ADDRESS } }],
    } });

    await handleAddressCallback(webhookData({ txid: REAL_TXID, sent_amount: 0.001 }), 'receive', CALLBACK_TOKEN);

    const data = db.receive.update.mock.calls[0][0].data;
    expect(data).toEqual({
      amount: Utils.btcToSats(0.0024943),
      calledBackTs: null,
      firstSeenTs: expect.any(Date),
      receiverFee: 0n,
      receiverInAmount: 0n,
      receiverOutAmount: 0n,
      senderInAmount: null,
      senderOutAmount: null,
      txInputs: Prisma.DbNull,
      txOutputs: Prisma.DbNull,
      fee: 2381n,
      txid: REAL_TXID,
    });
    expect(data).not.toHaveProperty('nonPayjoinTs');
  });

  it('never checks listUnspent for a "send" session (reserved-input check is receive-only)', async () => {
    const row = makeReceiveRow({ txid: GUESSED_TXID, reservedInputTxid: RESERVED_TXID, reservedInputVout: RESERVED_VOUT });
    db.send.findFirst.mockResolvedValue(row);
    db.send.update.mockResolvedValue({ ...row, txid: REAL_TXID });

    await handleAddressCallback(webhookData({ txid: REAL_TXID }), 'send', CALLBACK_TOKEN);

    expect(cnClient.listUnspent).not.toHaveBeenCalled();
    expect(db.send.update).toHaveBeenCalledWith({
      where: { id: row.id },
      data: expect.objectContaining({ txid: REAL_TXID }),
    });
  });

  it('selects the exact tokenized send when multiple pending sends share an address', async () => {
    const secondToken = 'second-callback-token';
    const row = makeReceiveRow({ id: 2, callbackToken: secondToken, txid: REAL_TXID });
    db.send.findFirst.mockResolvedValue(row);
    db.send.update.mockResolvedValue({ ...row });

    await handleAddressCallback(webhookData({ txid: REAL_TXID }), 'send', secondToken);

    expect(db.send.findFirst).toHaveBeenCalledWith({
      where: { address: RECEIVE_ADDRESS, confirmedTs: null, callbackToken: secondToken },
    });
    expect(db.send.update).toHaveBeenCalledWith({
      where: { id: 2 },
      data: expect.objectContaining({ txid: REAL_TXID }),
    });
  });

  // The webhook used to build every payload with appendReceiveStatus. On a send row that
  // reports the 0-conf window as "pending" (unconfirmed gates on the receive-only firstSeenTs)
  // and puts the signed fallback tx on the wire, which appendSendStatus deliberately strips.
  it('reports a broadcast, unconfirmed send as "unconfirmed" rather than "pending"', async () => {
    const row = makeReceiveRow({ txid: REAL_TXID, confirmedTs: null });
    db.send.findFirst.mockResolvedValue(row);
    db.send.update.mockResolvedValue({ ...row, txid: REAL_TXID });

    await handleAddressCallback(webhookData({ txid: REAL_TXID }), 'send', CALLBACK_TOKEN);

    expect(Utils.post).toHaveBeenCalled();
    expect((Utils.post as jest.Mock).mock.calls[0][1]).toMatchObject({ status: 'unconfirmed' });
  });

  it('never sends the signed fallback tx to a send webhook endpoint', async () => {
    const fallbackTxHex = '0200000001aabbccdd00000000';
    const row = makeReceiveRow({ txid: REAL_TXID, fallbackTxHex });
    db.send.findFirst.mockResolvedValue(row);
    db.send.update.mockResolvedValue({ ...row });

    await handleAddressCallback(webhookData({ txid: REAL_TXID }), 'send', CALLBACK_TOKEN);

    expect(Utils.post).toHaveBeenCalled();
    const postData = (Utils.post as jest.Mock).mock.calls[0][1];
    expect(postData).not.toHaveProperty('fallbackTxHex');
    expect(JSON.stringify(postData)).not.toContain(fallbackTxHex);
  });

  it('still reports a send fallback broadcast as "fallback"', async () => {
    const row = makeReceiveRow({ txid: REAL_TXID, fallbackTs: new Date() });
    db.send.findFirst.mockResolvedValue(row);
    db.send.update.mockResolvedValue({ ...row });

    await handleAddressCallback(webhookData({ txid: REAL_TXID }), 'send', CALLBACK_TOKEN);

    expect((Utils.post as jest.Mock).mock.calls[0][1]).toMatchObject({ status: 'fallback' });
  });

  it('rejects an underpaying send claimed against a txid we never broadcast (the forgery case)', async () => {
    const row = makeReceiveRow({ txid: GUESSED_TXID, amount: 100_000n });
    db.send.findFirst.mockResolvedValue(row);
    cnClient.getTransaction.mockResolvedValue({
      result: {
        txid: REAL_TXID,
        confirmations: 0,
        vout: [{ value: 0.0005, scriptPubKey: { address: RECEIVE_ADDRESS } }],
      },
    });

    await handleAddressCallback(webhookData({ txid: REAL_TXID }), 'send', CALLBACK_TOKEN);

    expect(db.send.update).not.toHaveBeenCalled();
    expect(Utils.post).not.toHaveBeenCalled();
    expect(cnClient.unwatch).not.toHaveBeenCalled();
  });

  // A shortfall against the txid validateAndBroadcastPayjoinPsbt already recorded is not a
  // forged claim — it's our own signed, broadcast proposal, and (with no fee_contribution
  // offered) the receiver is allowed to shave its fee-rate top-up off its own payee output
  // rather than the sender's. That must still be recorded and reported, confirmations and all.
  it('records an underpaying send when it matches the txid we already broadcast ourselves', async () => {
    const row = makeReceiveRow({ txid: REAL_TXID, amount: 100_000n });
    db.send.findFirst.mockResolvedValue(row);
    db.send.update.mockResolvedValue({ ...row, confirmedTs: new Date() });
    cnClient.getTransaction.mockResolvedValue({
      result: {
        txid: REAL_TXID,
        confirmations: 1,
        vout: [{ value: 0.0005, scriptPubKey: { address: RECEIVE_ADDRESS } }],
      },
    });

    await handleAddressCallback(webhookData({ txid: REAL_TXID, confirmations: 1 }), 'send', CALLBACK_TOKEN);

    expect(db.send.update).toHaveBeenCalledWith({
      where: { id: row.id },
      data: expect.objectContaining({ txid: REAL_TXID, confirmedTs: expect.any(Date) }),
    });
    expect(cnClient.unwatch).toHaveBeenCalled();
  });
});


describe('handleAddressCallback — sender fallback fee', () => {
  it.each([null, REAL_TXID, GUESSED_TXID])('reports the entire fallback fee with previous txid %s', async previousTxid => {
    const fallbackTs = previousTxid ? new Date() : null;
    const row = {
      ...makeReceiveRow({
        txid: previousTxid,
        fallbackTs,
        fallbackTxHex: 'deadbeef',
      }),
      senderFee: previousTxid ? 141n : null,
    };
    db.send.findFirst.mockResolvedValue(row);
    db.send.update.mockImplementation(async ({ data }: any) => ({ ...row, ...data }));
    cnClient.decodeRawTransaction.mockResolvedValue({ result: { tx: { txid: previousTxid ?? REAL_TXID } } });

    await handleAddressCallback(webhookData({ fees: 0.00000987 }), 'send', CALLBACK_TOKEN);

    expect(db.send.update).toHaveBeenCalledWith({
      where: { id: row.id },
      data: expect.objectContaining({
        fee: 987n,
        senderFee: 987n,
        senderInAmount: null,
        senderOutAmount: null,
        receiverInAmount: 0n,
        receiverOutAmount: 0n,
        txInputs: Prisma.DbNull,
        txOutputs: Prisma.DbNull,
        fallbackTs: fallbackTs ?? expect.any(Date),
      }),
    });
    expect(Utils.post).toHaveBeenCalledWith(CALLBACK_URL, expect.objectContaining({
      senderFee: '987',
      status: 'fallback',
    }));
  });

  it.each([false, true])('preserves the negotiated fee when fallback decoding fails: %s', async (decodeFails) => {
    const row = {
      ...makeReceiveRow({ txid: REAL_TXID, fallbackTxHex: 'deadbeef' }),
      senderFee: 800n,
    };
    db.send.findFirst.mockResolvedValue(row);
    db.send.update.mockImplementation(async ({ data }: any) => ({ ...row, ...data }));
    cnClient.decodeRawTransaction.mockResolvedValue(decodeFails
      ? { error: { message: 'decode failed' } }
      : { result: { tx: { txid: GUESSED_TXID } } });

    await handleAddressCallback(webhookData({ fees: 0.00000987 }), 'send', CALLBACK_TOKEN);

    const update = db.send.update.mock.calls[0][0].data;
    expect(update).not.toHaveProperty('senderFee');
    expect(update).not.toHaveProperty('fallbackTs');
    expect(Utils.post).toHaveBeenCalledWith(CALLBACK_URL, expect.objectContaining({
      senderFee: '800',
      status: 'unconfirmed',
    }));
  });
});


describe('callback delivery retries', () => {
  it.each(['send', 'receive'] as const)('retries failed %s confirmations after an earlier successful unconfirmed callback', async type => {
    let row: any = makeReceiveRow({ txid: REAL_TXID, calledBackTs: new Date(0) });
    const model = db[type];
    model.findFirst.mockImplementation(async () => row);
    model.findUnique.mockImplementation(async () => row);
    model.update.mockImplementation(async ({ data }: any) => { row = { ...row, ...data }; return row; });
    db.send.findMany.mockResolvedValue([]);
    db.receive.findMany.mockResolvedValue([]);
    model.findMany.mockImplementation(async () => row.calledBackTs ? [] : [{ id: row.id, address: row.address }]);
    cnClient.getTransaction.mockResolvedValue({ result: {
      txid: REAL_TXID, confirmations: 1,
      vout: [{ value: 0.001, scriptPubKey: { address: RECEIVE_ADDRESS } }],
    } });
    (Utils.post as jest.Mock).mockResolvedValue({ status: 400 });
    await handleAddressCallback(webhookData({ txid: REAL_TXID, confirmations: 1 }), type, CALLBACK_TOKEN);
    expect(row.confirmedTs).toBeInstanceOf(Date);
    expect(row.calledBackTs).toBeNull();
    expect(cnClient.unwatch).toHaveBeenCalled();

    for (const status of [-1, 500]) {
      (Utils.post as jest.Mock).mockResolvedValue({ status });
      await retryAddressCallbacks();
      expect(row.calledBackTs).toBeNull();
    }
    (Utils.post as jest.Mock).mockResolvedValue({ status: 204 });
    await retryAddressCallbacks();
    expect(row.calledBackTs).toBeInstanceOf(Date);
    expect(Utils.post).toHaveBeenLastCalledWith(CALLBACK_URL, expect.objectContaining({ status: 'confirmed' }));
    expect(cnClient.getTransaction).toHaveBeenCalledTimes(1);
    const attempts = (Utils.post as jest.Mock).mock.calls.length;
    await retryAddressCallbacks();
    expect(Utils.post).toHaveBeenCalledTimes(attempts);
  });

  it('rechecks delivery under the address lock before retrying', async () => {
    db.send.findMany.mockResolvedValue([{ id: 1, address: RECEIVE_ADDRESS }]);
    db.receive.findMany.mockResolvedValue([]);
    db.send.findUnique.mockResolvedValue(makeReceiveRow({ calledBackTs: new Date() }));
    await retryAddressCallbacks();
    expect(Utils.post).not.toHaveBeenCalled();
    expect(db.receive.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ firstSeenTs: { not: null } }),
    }));
  });
});
