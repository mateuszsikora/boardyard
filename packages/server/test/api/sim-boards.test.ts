import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { BoardSchema } from "@boardyard/shared";
import { expect, it } from "vitest";
import { boardViews } from "../../src/api/boards.ts";
import { ALICE, apiSetup } from "./helpers.ts";

const body = { chip: "esp32c6", mac: "02:00:00:00:00:01", image: "idle.bin" };
async function setup() {
  const api = await apiSetup();
  await mkdir(join(api.dataDir, "sim-images"));
  await writeFile(join(api.dataDir, "sim-images", body.image), "");
  return api;
}

it("validates the image and MAC and rejects conflicting definitions", async () => {
  const { call } = await setup();
  const add = (input: typeof body) => call("POST", "/sim-boards", { as: "owner", body: input });
  for (const change of [{ image: "../idle.bin" }, { image: "missing.bin" }, { mac: "bad" }]) {
    expect(await add({ ...body, ...change })).toMatchObject({
      status: 400,
      body: { error: { code: "invalid_request" } },
    });
  }
  const added = await add(body);
  expect(added.status).toBe(201);
  expect(await add(body)).toMatchObject({ status: 409, body: { error: { code: "board_unavailable" } } });
  await call("DELETE", `/sim-boards/${(added.body as { id: string }).id}`, { as: "owner" });
  expect(await add({ ...body, chip: "esp32" })).toMatchObject({
    status: 409,
    body: { error: { code: "board_unavailable" } },
  });
});

it("keeps simulator definitions owner-only and grants them only by family or board ID", async () => {
  const { call, repo, engine, events } = await setup();
  expect((await call("POST", "/sim-boards", { body })).status).toBe(403);
  const added = await call("POST", "/sim-boards", { as: "owner", body });
  expect(added.status).toBe(201);
  const { id } = added.body as { id: string };
  expect((await call("GET", "/sim-boards", { as: "owner" })).body).toEqual([{ id, ...body }]);
  const view = BoardSchema.parse(boardViews(repo.db, engine, [id])[0]);
  expect(view).toMatchObject({
    family: "sim",
    status: "free",
    recoverable: true,
    capabilities: { flash: true, reset: true },
    interfaces: [{ type: "uart", present: true, slot: null }],
  });
  expect(() => engine.requestLease(ALICE, { selector: { chip: "esp32c6" } })).toThrow(
    expect.objectContaining({ code: "no_matching_board" }),
  );
  expect((await call("DELETE", `/sim-boards/${id}`)).status).toBe(403);
  expect((await call("DELETE", `/sim-boards/${id}`, { as: "owner" })).status).toBe(200);
  expect(boardViews(repo.db, engine, [id])[0]?.status).toBe("offline");
  expect((await call("POST", "/sim-boards", { as: "owner", body })).body).toEqual(added.body);
  expect(engine.requestLease(ALICE, { selector: { boardId: id } }).kind).toBe("lease");
  expect(await call("DELETE", `/sim-boards/${id}`, { as: "owner" })).toMatchObject({
    status: 409,
    body: { error: { code: "board_unavailable" } },
  });
  expect(events.filter((e) => e.type === "board.status").map((e) => e.data.status)).toEqual([
    "offline",
    "free",
    "leased",
  ]);
});

it("retains a tainted simulator's identity and status while its definition is absent", async () => {
  const { call, repo, engine } = await setup();
  const added = await call("POST", "/sim-boards", { as: "owner", body });
  const { id } = added.body as { id: string };
  engine.setBoardStatus(id, "tainted", "flash verification failed");
  expect((await call("DELETE", `/sim-boards/${id}`, { as: "owner" })).status).toBe(200);
  expect(boardViews(repo.db, engine, [id])[0]).toMatchObject({ status: "tainted", interfaces: [{ present: false }] });
  expect((await call("POST", "/sim-boards", { as: "owner", body })).body).toEqual(added.body);
  expect(boardViews(repo.db, engine, [id])[0]).toMatchObject({ status: "tainted", interfaces: [{ present: true }] });
});
