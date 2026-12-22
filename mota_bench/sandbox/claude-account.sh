#!/bin/sh
# Stands in for `claude` in the account image. See Dockerfile.claude.
unset ANTHROPIC_BASE_URL ANTHROPIC_AUTH_TOKEN ANTHROPIC_API_KEY ANTHROPIC_MODEL \
      ANTHROPIC_DEFAULT_OPUS_MODEL ANTHROPIC_DEFAULT_SONNET_MODEL ANTHROPIC_DEFAULT_HAIKU_MODEL \
      ANTHROPIC_SMALL_FAST_MODEL CLAUDE_CODE_SUBAGENT_MODEL CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS
if [ -n "$HOME" ] && [ -d "$HOME/.claude" ]; then
  echo '{}' > "$HOME/.claude/settings.json"
fi
TOKEN_FILE="$HOME/.claude-oauth-token"
if [ -r "$TOKEN_FILE" ]; then
  CLAUDE_CODE_OAUTH_TOKEN="$(tr -d ' \r\n' < "$TOKEN_FILE")"
  export CLAUDE_CODE_OAUTH_TOKEN
fi
# A continued game: carry on the earlier conversation, whichever session id was asked for.
RESUME_FILE="$HOME/.claude-resume-session"
if [ -r "$RESUME_FILE" ] && { [ "$1" = "--session-id" ] || [ "$1" = "--resume" ]; }; then
  shift 2
  set -- --resume "$(tr -d ' \r\n' < "$RESUME_FILE")" "$@"
fi
exec /usr/local/lib/claude-real "$@"
