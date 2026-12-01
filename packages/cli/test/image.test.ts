import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  coldImage,
  coldPartitions,
  DEFAULT_APP_OFFSET,
  defaultOffset,
  loadImage,
  parsePartitionTable,
  partitionTableOf,
} from "../src/image.ts";
import { NVS_OFFSET, tempDir } from "./helpers.ts";
import { appImage, buildDir, PARTITIONS, partitionTable } from "./images.ts";

describe("defaultOffset", () => {
  it("puts an application image at 0x10000", () => {
    expect(defaultOffset(appImage())).toBe(DEFAULT_APP_OFFSET);
  });

  it("puts a merged image with a partition table at 0x8000 at 0x0, bootloader first or after 0x1000 bytes", () => {
    const bootloaderFirst = Buffer.alloc(0x9000, 0xff);
    bootloaderFirst[0] = 0xe9;
    Buffer.from(partitionTable()).copy(bootloaderFirst, 0x8000);
    expect(defaultOffset(bootloaderFirst)).toBe(0);
    const esp32 = Buffer.alloc(0x9000, 0xff);
    esp32[0x1000] = 0xe9;
    Buffer.from(partitionTable()).copy(esp32, 0x8000);
    expect(defaultOffset(esp32)).toBe(0);
  });

  it("gives no offset for a bootloader alone, which has no partition table", () => {
    const bootloader = Buffer.alloc(0x6000, 0x11);
    bootloader[0] = 0xe9;
    expect(defaultOffset(bootloader)).toBeNull();
  });

  it("gives no offset for anything else", () => {
    expect(defaultOffset(Buffer.from("not an image"))).toBeNull();
  });
});

describe("loadImage", () => {
  it("asks for --offset when it cannot tell a .bin's offset", async () => {
    const path = join(tempDir(), "data.bin");
    writeFileSync(path, "plain data");
    await expect(loadImage(path, undefined)).rejects.toThrow("pass --offset");
    expect(await loadImage(path, "0x200000")).toMatchObject({ kind: "bin", offset: 0x200000 });
  });

  it("reads a build directory through its flasher_args.json, and refuses --offset with it", async () => {
    const dir = buildDir();
    const image = await loadImage(dir, undefined);
    if (image.kind !== "build") throw new Error("expected a build");
    expect(image.parts.map((part) => part.offset)).toEqual([0x1000, 0x8000, 0x10000]);
    expect([...image.files.keys()].sort()).toEqual([
      "bootloader/bootloader.bin",
      "flasher_args.json",
      "hello.bin",
      "partition_table/partition-table.bin",
    ]);
    expect(image.chip).toBe("esp32");
    expect(await loadImage(join(dir, "flasher_args.json"), undefined)).toMatchObject({ kind: "build" });
    await expect(loadImage(dir, "0x0")).rejects.toThrow("--offset applies to a single .bin");
  });
});

describe("partition tables", () => {
  it("reads the entries of a table", () => {
    expect(parsePartitionTable(partitionTable())).toEqual(PARTITIONS);
  });

  it("finds the table in a merged image at 0x8000, and none in an application image", async () => {
    const merged = Buffer.alloc(0x9000, 0xff);
    merged[0x1000] = 0xe9;
    Buffer.from(partitionTable()).copy(merged, 0x8000);
    expect(partitionTableOf({ kind: "bin", name: "merged.bin", offset: 0, data: merged })).toEqual(PARTITIONS);
    expect(partitionTableOf({ kind: "bin", name: "app.bin", offset: 0x10000, data: appImage() })).toBeNull();
  });

  it("erases nvs, phy and file systems, keeping what the image writes there", () => {
    const cold = coldPartitions(PARTITIONS);
    expect(cold.map((partition) => partition.label)).toEqual(["nvs", "phy_init", "storage"]);
    const nvsData = Buffer.alloc(0x100, 0x42);
    const image = coldImage({ kind: "bin", name: "nvs.bin", offset: NVS_OFFSET + 0x1000, data: nvsData }, cold);
    if (image.kind !== "build") throw new Error("expected a build");
    const nvs = image.parts[0]?.data ?? new Uint8Array();
    expect(nvs.length).toBe(0x6000);
    expect(nvs[0]).toBe(0xff);
    expect(nvs[0x1000]).toBe(0x42);
    expect(nvs[0x1100]).toBe(0xff);
    const args = JSON.parse(Buffer.from(image.files.get("flasher_args.json") ?? []).toString());
    expect(Object.keys(args.flash_files)).toEqual(["0x9000", "0xf000", "0x110000"]);
  });
});
