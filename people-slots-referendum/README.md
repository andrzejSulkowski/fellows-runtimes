# People slots referendum

Doubles the four slot parameters of People Polkadot through the `TechnicalMaintenance` origin of
Asset Hub Polkadot, on a local Chopsticks fork of Polkadot, Asset Hub and People.

| Parameter                        | Now | After |
| -------------------------------- | --- | ----- |
| `StmtStoreSlotsPerPeriod`        | 20  | 40    |
| `LiteStmtStoreSlotsPerPeriod`    | 10  | 20    |
| `NotificationSlotsPerPeriod`     | 16  | 32    |
| `LiteNotificationSlotsPerPeriod` | 8   | 16    |

## Run

```sh
pnpm install        # also generates the typed chain descriptors
pnpm fork           # terminal 1: starts the fork and keeps running
pnpm double-slots   # terminal 2: dispatches the change and checks the result
```

The fork is ready when its log shows `Connected relaychain 'Polkadot' with parachain 'Polkadot People'`.

| Chain              | Endpoint              |
| ------------------ | --------------------- |
| Polkadot           | `ws://localhost:8000` |
| Asset Hub Polkadot | `ws://localhost:8001` |
| People Polkadot    | `ws://localhost:8002` |

Each start of the fork copies the current live state. Restart it to undo the change.

## What the script does

1. Reads the four values from People and stops if they are not the "Now" values above.
2. Builds the call for People: `Utility.batch_all` of four `Parameters.set_parameter` calls.
3. Builds the call for Asset Hub: `PolkadotXcm.send` to People with `UnpaidExecution` and a
   `Transact` of the People call. This call is the proposal of the referendum.
4. Writes the Asset Hub call into the Asset Hub scheduler with the `TechnicalMaintenance` origin and
   builds a block. A passed referendum on the `technical_maintenance` track ends with the same
   step. The fork holds no vote.
5. Builds a People block and checks that the XCM ran, that four parameters were updated and that
   People reports the "After" values.

The script prints both calls as hex. It signs nothing and sends nothing to a live chain.

## On mainnet

The Asset Hub call is 50 bytes, so `Referenda.submit` on Asset Hub can carry it as an `Inline`
proposal with the origin `Origins(TechnicalMaintenance)`. No preimage is needed. The track is 16,
`technical_maintenance`.

## Maintenance

- The values to set are in `SLOTS` in `src/double-slots.ts`.
- After a runtime upgrade of Asset Hub or People, refresh the descriptors: `pnpm papi update`.
- Chopsticks is pinned to 1.6.5. Version 1.4.2 cannot connect the relay chain: it does not know the
  paged downward message queue.
- The Chopsticks configs set no `db`, so nothing is cached between runs.
- Each Chopsticks config uses the `polkadot.io` endpoint of its chain. If the fork stops with
  `No response received from RPC endpoint in 60s`, that endpoint did not answer: start the fork
  again, or set another endpoint in `chopsticks/*.yml`.
- A second run on the same fork stops at step 1, because the values are already doubled.
