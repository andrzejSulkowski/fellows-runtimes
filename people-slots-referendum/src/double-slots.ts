/**
 * Doubles the four slot parameters of People Polkadot on a local Chopsticks fork.
 *
 * The change is dispatched the way a passed referendum on the Asset Hub `technical_maintenance`
 * track would dispatch it:
 *
 * 1. Asset Hub runs `PolkadotXcm.send` with the `Origins::TechnicalMaintenance` origin.
 * 2. People receives the XCM from the Asset Hub `TechnicalMaintenance` plurality.
 * 3. The XCM runs `Utility.batch_all` with one `Parameters.set_parameter` call per slot parameter.
 *
 * No vote is held on the fork. The script writes the call into the Asset Hub scheduler with the
 * `TechnicalMaintenance` origin, which is the step a passed referendum ends with.
 *
 * Start the fork first (`pnpm fork`), then run `pnpm double-slots`.
 */
import {
	XcmV2OriginKind,
	XcmV3WeightLimit,
	XcmV5Instruction,
	XcmV5Junction,
	XcmV5Junctions,
	XcmVersionedLocation,
	XcmVersionedXcm,
	ah,
	people,
} from "@polkadot-api/descriptors";
import { Binary, Enum, type PolkadotClient } from "polkadot-api";
import { createWsClient } from "polkadot-api/ws";

const AH_WS = process.env.AH_WS ?? "ws://localhost:8001";
const PEOPLE_WS = process.env.PEOPLE_WS ?? "ws://localhost:8002";

/** Para id of People Polkadot. */
const PEOPLE_PARA_ID = 1004;

/** The scheduler stores a call inline only up to this size. A larger call needs a preimage. */
const MAX_INLINE_CALL_BYTES = 128;

/** How many Asset Hub blocks to build while waiting for the scheduler to dispatch the call. */
const MAX_AH_BLOCKS = 3;

/** How many People blocks to build while waiting for the XCM to arrive. */
const MAX_PEOPLE_BLOCKS = 5;

/**
 * The parameters to set: the value expected on chain now and the doubled value.
 *
 * The full-person parameter comes before its lite counterpart. The runtime caps a lite value at
 * the full-person value, so both are raised together.
 */
const SLOTS = [
	{ name: "StmtStoreSlotsPerPeriod", from: 20, to: 40 },
	{ name: "LiteStmtStoreSlotsPerPeriod", from: 10, to: 20 },
	{ name: "NotificationSlotsPerPeriod", from: 16, to: 32 },
	{ name: "LiteNotificationSlotsPerPeriod", from: 8, to: 16 },
] as const;

type SlotName = (typeof SLOTS)[number]["name"];
type SlotValues = Record<SlotName, number>;

const ahClient = createWsClient(AH_WS);
const peopleClient = createWsClient(PEOPLE_WS);
const ahApi = ahClient.getTypedApi(ah);
const peopleApi = peopleClient.getTypedApi(people);

/** Reads the values that the People runtime uses now, through the view functions of `Resources`. */
async function readSlots(): Promise<SlotValues> {
	const view = peopleApi.view.Resources;
	const at = { at: "best" } as const;
	const [stmt, liteStmt, notification, liteNotification] = await Promise.all([
		view.get_stmt_store_slots_per_period(at),
		view.get_lite_stmt_store_slots_per_period(at),
		view.get_notification_slots_per_period(at),
		view.get_lite_notification_slots_per_period(at),
	]);
	return {
		StmtStoreSlotsPerPeriod: stmt,
		LiteStmtStoreSlotsPerPeriod: liteStmt,
		NotificationSlotsPerPeriod: notification,
		LiteNotificationSlotsPerPeriod: liteNotification,
	};
}

/** The call that People runs: one `set_parameter` per slot parameter, all or nothing. */
function buildPeopleCall() {
	const calls = SLOTS.map(
		({ name, to }) =>
			peopleApi.tx.Parameters.set_parameter({
				key_value: Enum("StatementStorage", Enum(name, [to])),
			}).decodedCall,
	);
	return peopleApi.tx.Utility.batch_all({ calls });
}

/**
 * The call that Asset Hub runs with the `TechnicalMaintenance` origin. This is the proposal of the
 * referendum.
 *
 * `PolkadotXcm.send` puts the origin in front of the message as a plurality. People lets Asset Hub
 * pluralities execute without payment, and `OriginKind::Xcm` hands that plurality to the call as
 * its origin.
 */
function buildAssetHubCall(peopleCall: Uint8Array) {
	return ahApi.tx.PolkadotXcm.send({
		dest: XcmVersionedLocation.V5({
			parents: 1,
			interior: XcmV5Junctions.X1(XcmV5Junction.Parachain(PEOPLE_PARA_ID)),
		}),
		message: XcmVersionedXcm.V5([
			XcmV5Instruction.UnpaidExecution({
				weight_limit: XcmV3WeightLimit.Unlimited(),
				check_origin: undefined,
			}),
			XcmV5Instruction.Transact({
				origin_kind: XcmV2OriginKind.Xcm(),
				fallback_max_weight: undefined,
				call: peopleCall,
			}),
		]),
	});
}

/** Builds one block on a Chopsticks chain and waits until the client has seen it. */
async function newBlock(client: PolkadotClient): Promise<string> {
	const hash = await client._request<string>("dev_newBlock", []);
	const deadline = Date.now() + 30_000;
	while (Date.now() < deadline) {
		const [best] = await client.getBestBlocks();
		if (best?.hash === hash) return hash;
		await sleep(100);
	}
	throw new Error(`The client did not see the new block ${hash}`);
}

/**
 * Puts `call` in the Asset Hub scheduler so that one of the next blocks dispatches it with the
 * `TechnicalMaintenance` origin.
 *
 * The Asset Hub scheduler counts in relay chain blocks. A block services the agendas from
 * `IncompleteSince` up to the relay chain block number that the block before it recorded. When two
 * Asset Hub blocks share a relay parent, that number is already serviced, so the entry goes to the
 * first number that is still open.
 */
async function scheduleAsTechnicalMaintenance(call: Uint8Array): Promise<void> {
	if (call.length > MAX_INLINE_CALL_BYTES) {
		throw new Error(
			`The call is ${call.length} bytes. The scheduler stores at most ${MAX_INLINE_CALL_BYTES} bytes inline.`,
		);
	}
	const at = { at: "best" } as const;
	const [lastRelayBlock, incompleteSince] = await Promise.all([
		ahApi.query.ParachainSystem.LastRelayChainBlockNumber.getValue(at),
		ahApi.query.Scheduler.IncompleteSince.getValue(at),
	]);
	const when = Math.max(lastRelayBlock, incompleteSince ?? lastRelayBlock);
	await ahClient._request("dev_setStorage", [
		{
			Scheduler: {
				Agenda: [
					[
						[when],
						[
							{
								call: { Inline: Binary.toHex(call) },
								origin: { Origins: "TechnicalMaintenance" },
							},
						],
					],
				],
			},
		},
	]);
}

/**
 * Builds Asset Hub blocks until one dispatches the scheduled call, and checks that it sent the
 * XCM.
 */
async function dispatchOnAssetHub(): Promise<void> {
	for (let attempt = 1; attempt <= MAX_AH_BLOCKS; attempt++) {
		const hash = await newBlock(ahClient);
		const events = await ahApi.query.System.Events.getValue({ at: hash });

		const dispatched = events
			.map(({ event }) => event)
			.find((event) => event.type === "Scheduler" && event.value.type === "Dispatched");
		if (dispatched?.type !== "Scheduler" || dispatched.value.type !== "Dispatched") continue;
		if (!dispatched.value.value.result.success) {
			throw new Error(
				`The scheduled call failed on Asset Hub: ${stringify(dispatched.value.value.result.value)}`,
			);
		}
		const sent = events.some(
			({ event }) => event.type === "PolkadotXcm" && event.value.type === "Sent",
		);
		if (!sent) throw new Error("Asset Hub dispatched the call but sent no XCM");
		console.log(`  Asset Hub block ${hash}: call dispatched, XCM sent`);
		return;
	}
	throw new Error(`Asset Hub did not dispatch the scheduled call within ${MAX_AH_BLOCKS} blocks`);
}

/**
 * Builds People blocks until one processes the XCM, and returns how many parameters it updated.
 *
 * A processed XCM does not prove that the call inside it succeeded: `Transact` reports success even
 * when the call fails. The `Parameters.Updated` events and the values read afterwards prove it.
 */
async function processOnPeople(): Promise<number> {
	for (let attempt = 1; attempt <= MAX_PEOPLE_BLOCKS; attempt++) {
		// Chopsticks hands the message to People shortly after the Asset Hub block.
		await sleep(500);
		const hash = await newBlock(peopleClient);
		const events = await peopleApi.query.System.Events.getValue({ at: hash });

		const processed = events
			.map(({ event }) => event)
			.find((event) => event.type === "MessageQueue" && event.value.type === "Processed");
		if (processed?.type !== "MessageQueue" || processed.value.type !== "Processed") continue;
		if (!processed.value.value.success) {
			throw new Error(`People failed to execute the XCM: ${stringify(processed.value.value)}`);
		}
		const updated = events.filter(
			({ event }) => event.type === "Parameters" && event.value.type === "Updated",
		).length;
		console.log(`  People block ${hash}: XCM processed, ${updated} parameters updated`);
		return updated;
	}
	throw new Error(`People did not process the XCM within ${MAX_PEOPLE_BLOCKS} blocks`);
}

function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

function stringify(value: unknown): string {
	return JSON.stringify(value, (_key, v) => (typeof v === "bigint" ? v.toString() : v));
}

function printSlots(title: string, values: SlotValues): void {
	console.log(title);
	for (const { name } of SLOTS) console.log(`  ${name.padEnd(32)} ${values[name]}`);
}

async function main(): Promise<void> {
	const before = await readSlots();
	printSlots("Slots on People before:", before);
	for (const { name, from } of SLOTS) {
		if (before[name] !== from) {
			throw new Error(`${name} is ${before[name]} on chain, expected ${from}. Update SLOTS.`);
		}
	}

	const peopleCall = await buildPeopleCall().getEncodedData();
	const ahCall = await buildAssetHubCall(peopleCall).getEncodedData();
	console.log(`\nCall on People (${peopleCall.length} bytes):\n  ${Binary.toHex(peopleCall)}`);
	console.log(
		`Call on Asset Hub, the referendum proposal (${ahCall.length} bytes):\n  ${Binary.toHex(ahCall)}`,
	);

	console.log("\nDispatching with the TechnicalMaintenance origin:");
	await scheduleAsTechnicalMaintenance(ahCall);
	await dispatchOnAssetHub();
	const updated = await processOnPeople();

	const after = await readSlots();
	printSlots("\nSlots on People after:", after);
	if (updated !== SLOTS.length) {
		throw new Error(`People updated ${updated} parameters, expected ${SLOTS.length}`);
	}
	for (const { name, to } of SLOTS) {
		if (after[name] !== to) throw new Error(`${name} is ${after[name]}, expected ${to}`);
	}
	console.log("\nAll four slot parameters are doubled.");
}

main()
	.catch((error) => {
		console.error(`\nFailed: ${error instanceof Error ? error.message : stringify(error)}`);
		process.exitCode = 1;
	})
	.finally(() => {
		ahClient.destroy();
		peopleClient.destroy();
	});
