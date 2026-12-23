ALTER TABLE "receive" ADD COLUMN "proposal_snapshot" JSONB;

-- Preserve in-flight proposals created before this column existed. Rows already
-- classified as ordinary/fallback have lost their proposal accounting fields.
UPDATE "receive"
SET "proposal_snapshot" = jsonb_build_object(
  'amount', "amount"::text,
  'fee', "fee"::text,
  'receiverFee', "receiver_fee"::text,
  'receiverInAmount', "receiver_input_amount"::text,
  'receiverOutAmount', "receiver_output_amount"::text,
  'senderInAmount', "sender_input_amount"::text,
  'senderOutAmount', "sender_output_amount"::text,
  'txInputs', "tx_inputs",
  'txOutputs', "tx_outputs"
)
WHERE "reserved_input_txid" IS NOT NULL
  AND "txid" IS NOT NULL
  AND "non_payjoin_ts" IS NULL
  AND "fallback_broadcast_ts" IS NULL
  AND "fee" IS NOT NULL
  AND "receiver_fee" IS NOT NULL
  AND "receiver_input_amount" IS NOT NULL
  AND "receiver_output_amount" IS NOT NULL
  AND "sender_input_amount" IS NOT NULL
  AND "sender_output_amount" IS NOT NULL;
