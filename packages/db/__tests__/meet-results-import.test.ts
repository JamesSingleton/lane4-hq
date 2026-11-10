import { beforeEach, describe, expect, it, vi } from "vitest";

type Chain = Record<string, ReturnType<typeof vi.fn>> & PromiseLike<unknown>;

function chain(result: unknown): Chain {
  const c = {} as Chain;
  for (const method of ["from", "where", "set", "values"]) {
    c[method] = vi.fn(() => c);
  }
  // biome-ignore lint/suspicious/noThenProperty: drizzle builders are thenable
  (c as { then: PromiseLike<unknown>["then"] }).then = (resolve, reject) =>
    Promise.resolve(result).then(resolve, reject);
  return c;
}

const selectQueue: unknown[][] = [];
const inserts: { table: unknown; chain: Chain }[] = [];
const updates: Chain[] = [];

const select = vi.fn(() => chain(selectQueue.shift() ?? []));
const insert = vi.fn((table: unknown) => {
  const c = chain(undefined);
  inserts.push({ table, chain: c });
  return c;
});
const update = vi.fn(() => {
  const c = chain(undefined);
  updates.push(c);
  return c;
});

vi.mock("../src/client", () => ({
  db: {
    select: () => select(),
    insert: (table: unknown) => insert(table),
    update: () => update(),
  },
}));

const findSwimmerBestTime = vi.fn();

vi.mock("../src/queries/progression", () => ({
  findSwimmerBestTime: (...args: unknown[]) => findSwimmerBestTime(...args),
  recomputeBestTimesForSwimmers: vi.fn(),
  upsertBestTime: vi.fn(),
}));

const { meetEntries, meetResults } = await import("../src/schema/index");
const { addMeetEntries, upsertImportedMeetResults } = await import(
  "../src/queries/meets"
);

const free50 = { id: "event-50", eventKey: "50_FREE_SCY", stroke: "free" };
const free100 = { id: "event-100", eventKey: "100_FREE_SCY", stroke: "free" };
const relay = {
  id: "event-relay",
  eventKey: "200_free_relay",
  stroke: "free_relay",
};

/** Queue the three reads: meet events, existing results, best times. */
function queueMeet(input: {
  events?: unknown[];
  existing?: unknown[];
  bests?: unknown[];
}) {
  selectQueue.push(
    input.events ?? [free50, free100],
    input.existing ?? [],
    input.bests ?? [],
  );
}

function insertedResults() {
  return inserts
    .filter((i) => i.table === meetResults)
    .flatMap((i) => i.chain.values.mock.calls[0]?.[0] as unknown[]);
}

beforeEach(() => {
  selectQueue.length = 0;
  inserts.length = 0;
  updates.length = 0;
  vi.clearAllMocks();
});

describe("upsertImportedMeetResults", () => {
  it("does nothing for an empty file", async () => {
    await upsertImportedMeetResults("meet-1", []);
    expect(select).not.toHaveBeenCalled();
    expect(insert).not.toHaveBeenCalled();
  });

  it("writes a whole file with three reads and one insert", async () => {
    queueMeet({});
    const rows = Array.from({ length: 300 }, (_, i) => ({
      meetEventId: i % 2 === 0 ? "event-50" : "event-100",
      swimmerId: `swimmer-${Math.floor(i / 2)}`,
      timeMs: 30000 + i,
    }));

    await upsertImportedMeetResults("meet-1", rows);

    expect(select).toHaveBeenCalledTimes(3);
    expect(insert).toHaveBeenCalledTimes(1);
    expect(update).not.toHaveBeenCalled();
    expect(findSwimmerBestTime).not.toHaveBeenCalled();
    expect(insertedResults()).toHaveLength(300);
  });

  it("records the best time the swimmer had before each swim", async () => {
    queueMeet({
      bests: [
        { swimmerId: "swimmer-1", eventKey: "50_FREE_SCY", timeMs: 26000 },
      ],
    });

    await upsertImportedMeetResults("meet-1", [
      {
        meetEventId: "event-50",
        swimmerId: "swimmer-1",
        timeMs: 25500,
        round: "prelim",
      },
      {
        meetEventId: "event-50",
        swimmerId: "swimmer-1",
        timeMs: 25800,
        round: "final",
      },
      { meetEventId: "event-50", swimmerId: "swimmer-2", timeMs: 31000 },
    ]);

    expect(insertedResults()).toEqual([
      expect.objectContaining({ round: "prelim", previousBestTimeMs: 26000 }),
      // The prelim earlier in the same file is the best time going in.
      expect.objectContaining({ round: "final", previousBestTimeMs: 25500 }),
      expect.objectContaining({
        swimmerId: "swimmer-2",
        previousBestTimeMs: null,
      }),
    ]);
  });

  it("ignores disqualified swims when tracking the best time", async () => {
    queueMeet({});

    await upsertImportedMeetResults("meet-1", [
      {
        meetEventId: "event-50",
        swimmerId: "swimmer-1",
        timeMs: 25000,
        isDq: true,
        round: "prelim",
      },
      {
        meetEventId: "event-50",
        swimmerId: "swimmer-1",
        timeMs: 25800,
        round: "final",
      },
    ]);

    expect(insertedResults()[1]).toMatchObject({ previousBestTimeMs: null });
  });

  it("looks up a best stored under another key for the same swim", async () => {
    queueMeet({
      bests: [
        { swimmerId: "swimmer-1", eventKey: "100_FREE_SCY", timeMs: 58000 },
      ],
    });
    findSwimmerBestTime.mockResolvedValue({ timeMs: 27000 });

    await upsertImportedMeetResults("meet-1", [
      { meetEventId: "event-50", swimmerId: "swimmer-1", timeMs: 26500 },
    ]);

    expect(findSwimmerBestTime).toHaveBeenCalledWith(
      "swimmer-1",
      "50_FREE_SCY",
    );
    expect(insertedResults()[0]).toMatchObject({ previousBestTimeMs: 27000 });
  });

  it("updates a result that a second upload repeats", async () => {
    queueMeet({
      existing: [
        {
          id: "result-1",
          meetEventId: "event-50",
          swimmerId: "swimmer-1",
          round: null,
        },
      ],
    });

    await upsertImportedMeetResults("meet-1", [
      {
        meetEventId: "event-50",
        swimmerId: "swimmer-1",
        timeMs: 25100,
        place: 2,
      },
      {
        meetEventId: "event-50",
        swimmerId: "swimmer-1",
        timeMs: 25900,
        round: "final",
      },
    ]);

    expect(updates).toHaveLength(1);
    expect(updates[0]?.set).toHaveBeenCalledWith(
      expect.objectContaining({ timeMs: 25100, place: 2 }),
    );
    expect(insertedResults()).toEqual([
      expect.objectContaining({ round: "final", timeMs: 25900 }),
    ]);
  });

  it("keeps the later row when a file repeats a swim", async () => {
    queueMeet({});

    await upsertImportedMeetResults("meet-1", [
      { meetEventId: "event-50", swimmerId: "swimmer-1", timeMs: 25100 },
      { meetEventId: "event-50", swimmerId: "swimmer-1", timeMs: 25300 },
    ]);

    expect(insertedResults()).toEqual([
      expect.objectContaining({ timeMs: 25300, previousBestTimeMs: null }),
    ]);
  });

  it("rejects an individual time on a relay event", async () => {
    queueMeet({ events: [relay] });

    await expect(
      upsertImportedMeetResults("meet-1", [
        { meetEventId: "event-relay", swimmerId: "swimmer-1", timeMs: 95000 },
      ]),
    ).rejects.toThrow("Relay times are recorded as team results");
    expect(insert).not.toHaveBeenCalled();
  });
});

describe("addMeetEntries", () => {
  it("inserts every entry at once with the single-entry defaults", async () => {
    await addMeetEntries("meet-1", [
      {
        meetEventId: "event-50",
        membershipId: "membership-1",
        seedTimeMs: 25100,
        status: "draft",
      },
      {
        meetEventId: "event-100",
        membershipId: "membership-1",
        status: "approved",
        seedTimeSource: "no_time",
      },
    ]);

    expect(insert).toHaveBeenCalledTimes(1);
    expect(inserts[0]?.table).toBe(meetEntries);
    expect(inserts[0]?.chain.values.mock.calls[0]?.[0]).toEqual([
      expect.objectContaining({
        meetId: "meet-1",
        seedTimeMs: 25100,
        seedTimeSource: "personal_best",
        status: "draft",
        exhibition: false,
      }),
      expect.objectContaining({
        seedTimeMs: null,
        seedTimeSource: "no_time",
        status: "approved",
      }),
    ]);
  });

  it("does nothing for no entries", async () => {
    await addMeetEntries("meet-1", []);
    expect(insert).not.toHaveBeenCalled();
  });
});
