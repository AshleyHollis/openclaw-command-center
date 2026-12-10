# Voice Call reservation prototype

This throwaway prototype asks whether the existing OpenClaw keyed-state worker can admit a single dispatch and preserve its outcome across interruption. The Gateway and SQLite state are disposable. A fictional provider writes a receipt to a fixture file. No telephony service is configured.

## Run

Use a Linux checkout of this branch with dependencies installed. The second argument must name the installed OpenClaw 2026.12.3 package built from `63ecb45d19ef5f0611da1c3e06f84ef81be63791`. The script checks the build identity and uses the repository’s loopback-only child guard.

```sh
node test/support/prototypes/voice-reservation/life-voice-reservation-prototype.mjs "$PWD" "$PWD/node_modules/openclaw"
```

The output records the state returned by the prototype and the fictional dispatch count after each scenario. The run exercises process death before recording a claim, after a claim but before provider dispatch, and after provider dispatch but before local receipt publication. It also compares concurrent claims and observes the behavior of the bounded store. The default run explicitly refuses new rows at capacity. Add `--default-overflow` to reproduce the SDK default evicting a recorded reservation under the same load.

The run uses the Gateway-attested operator identity and native RPC write scope. It reads the requester Conversation through the current Session owner, stops a request after the operator disconnects, and performs a real reset while dispatch is waiting. The reset keeps the Session ID and changes the lifecycle revision. Both belong in the reservation. The fixture approval file and the fictional dispatch journal are test scaffolding. The production Voice Call contract still needs its own provider recovery, durable retention, and verification at its actual dispatch boundary.
