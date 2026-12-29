# How to try this app

Dafter runs voice agents. What can be tried here is its admin page, the config store: sign in, look at agents, profiles, tenants, languages, channels, defaults and LLMs, change one, and publish or roll back a release under Ship.

The page is at `/`, and its sections are at `/#/agents`, `/#/profiles`, `/#/tenants`, `/#/languages`, `/#/channels`, `/#/defaults`, `/#/llms`, `/#/changes`, `/#/preview`, `/#/releases` and `/#/history`. There is no `/admin/` page. Every test starts signed in.

The server starts with the catalog of the repository as test data, in a new database:

- Languages has 5 rows, sorted by name: "English (India) (en-IN)", "Hindi (hi)", "Kannada (India) (kn-IN)", "Marathi (India) (mr-IN)" and "Telugu (India) (te-IN)".
- LLMs has 10 rows, 1 that starts with `sarvam/`, 3 with `groq/`, 2 with `google/` and 4 with `openrouter/`.
- Profiles has `support`, `scribe-gemini` and `scribe-nvidia`. Tenants has `t_9c21a4be`.
- Agents and Changes are empty. Releases has release 1, and History shows how the catalog was loaded.

Calls, speech, recording and phone numbers cannot be tried, because they need LiveKit, workers and paid providers.

The values below are only for this test and open nothing else.

```json
{
  "install": "make generate && cd go && go build -o ../dafter-control-under-test ./cmd/dafter-control",
  "start": "./dafter-control-under-test",
  "address": "http://127.0.0.1:8081",
  "ready": "/",
  "ready_seconds": 60,
  "env": {
    "DAFTER_ADMIN_TOKEN": "only-a-test-token-for-proofs-0001",
    "DAFTER_LIVEKIT_API_KEY": "devkey",
    "DAFTER_LIVEKIT_API_SECRET": "only-a-test-secret-for-proofs-0001"
  },
  "sign_in": [
    {"do": "open", "path": "/"},
    {"do": "fill", "label": "Your name", "text": "Proof"},
    {"do": "fill", "label": "Admin token", "text": "only-a-test-token-for-proofs-0001"},
    {"do": "click", "role": "button", "name": "Sign in"}
  ]
}
```
