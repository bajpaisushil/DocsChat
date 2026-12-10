-- Groq (groq.com) joins the providers a user can bring their own key for.
-- The provider list lives in a CHECK constraint, so widening it is a constraint swap.

ALTER TABLE user_api_keys DROP CONSTRAINT IF EXISTS user_api_keys_provider_check;
ALTER TABLE user_api_keys
  ADD CONSTRAINT user_api_keys_provider_check CHECK (provider IN ('anthropic', 'openai', 'xai', 'groq'));
