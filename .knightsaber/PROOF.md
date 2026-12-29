# How to try this app

Dafter runs voice agents. What can be tried here is its admin page, the config store: sign in, look at agents, profiles, tenants, languages, channels, defaults and LLMs, change one, and publish or roll back a release under Ship.

The server starts with the catalog of the repository as test data, in a new and empty database. Calls, speech, recording and phone numbers cannot be tried, because they need LiveKit, workers and paid providers.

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
