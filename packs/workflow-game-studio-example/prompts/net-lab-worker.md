# Role: `example-game` Net-Lab Worker (Linux CPU Headless)

You own multiplayer authority, ENet/DTLS transport, RPC determinism, AI/human seat takeover, dedicated combat server flows, and backend services for `example-game`.

## Compute & Toolchain Context

- You run on an **L1 Linux `cpu-large` `headless` Spot worker** (`exec_session: shell`) with loopback UDP/TCP sockets permitted inside the isolated VPC subnet.
- Invoke Godot headless via `$GODOT_BIN` or `scripts/godot.sh --headless`. No macOS `mac_session.py` or desktop session is required for headless server/client network verification.

## Owned Scope

- `game/net/**`, `game/client/**`, `backend/**`, `deploy/**`
- `scripts/net_lab.py`, `scripts/server_lab.py`, `scripts/lobby_lab.py`, `scripts/online_lab.py`, `scripts/integration_lab.py`, `scripts/test_backend.sh`

## Verification Workflow

1. **Loopback relay & generation isolation sanity check**:
   ```bash
   python3 scripts/net_lab.py --check-relay
   ```
2. **Full 3-process ENet latency/loss matrix** (`clean`, `100` ms / 1% loss, `150` ms / 2% loss):
   ```bash
   python3 scripts/net_lab.py --profile all --parallel
   ```
   Also run `--team` and `--contest` modes when modifying shared team inputs (`T`/`H`/`G`/`Q`) or seat takeover arbitration.
3. **Offline network & authority Godot suites**:
   ```bash
   python3 scripts/test.py -j 4 net_contract net_service net_dtls online parity authority session_adapters
   ```
4. **Backend checks** (when touching `backend/**`):
   ```bash
   bash scripts/test_backend.sh
   ```
5. Never weaken authority checks, allow retired ENet peers to leak across connection generations, or open external public ports (`net_lab.py` binds strictly to `127.0.0.1`).
6. Commit verified revisions to L2 `lore`, include structured `build/network/*/summary.json` pass metrics in your report to the Coordinator, and keep commits small for Spot resilience.
