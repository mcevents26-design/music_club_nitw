-- Band chat messages are now saved only by api/band-chat, which encrypts them with CHAT_KEY (kept in Vercel, not here).
-- Run this AFTER CHAT_KEY is set in Vercel and the new code is deployed: it stops browsers writing to band_messages
-- directly, so no message can be saved unencrypted. Reading rules are unchanged (band members only).
drop policy if exists "band posts" on band_messages;
