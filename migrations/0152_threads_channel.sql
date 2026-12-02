-- Threads as a channel.
--
-- Only `accounts.channel` carries a CHECK on the channel name, exactly as
-- migration 0114 found for Bluesky. Events, jobs, actions, relationships and
-- conversations store the channel as plain text, so widening this one
-- constraint is the whole schema change: a Threads account is an ordinary row
-- with a browser session beside it, its posts are ordinary actions under the
-- unique index on `actions.idempotency_key`, and nothing about it is stored
-- that an X account does not already store.
--
-- The list is the one in ChannelId (packages/shared/src/contracts/enums.ts).
-- tests/integration/statusConstraints.test.ts writes every value of it.

ALTER TABLE accounts DROP CONSTRAINT IF EXISTS accounts_channel_check;
ALTER TABLE accounts
  ADD CONSTRAINT accounts_channel_check
  CHECK (channel IN ('mock','x','bluesky','farcaster','threads','discord','telegram','slack','email','http'));
