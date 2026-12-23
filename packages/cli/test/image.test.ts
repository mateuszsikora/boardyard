import { execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { createWriteStream, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { MAX_FLASH_IMAGE_BYTES } from "@boardyard/shared";
import { describe, expect, it } from "vitest";
import {
  coldImage,
  coldPartitions,
  DEFAULT_APP_OFFSET,
  defaultOffset,
  describeImage,
  imageForm,
  type LocalImage,
  loadImage,
  loadImageWithParts,
  parsePartitionTable,
  parsePartSpec,
  partitionTableOf,
} from "../src/image.ts";
import { NVS_OFFSET, tempDir } from "./helpers.ts";
import { appFile, appImage, buildDir, PARTITIONS, partitionTable, sparseFile } from "./images.ts";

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

  it("refuses a flasher_args.json that names a file outside the build directory, though the file exists", async () => {
    const parent = tempDir("by-outside-");
    const dir = join(parent, "build");
    mkdirSync(dir);
    writeFileSync(join(parent, "data.bin"), "data");
    for (const [file, problem] of [
      ["../data.bin", "leaves the build directory with .."],
      ["..\\data.bin", "leaves the build directory with .."],
      [join(parent, "data.bin"), "is an absolute path"],
    ]) {
      writeFileSync(join(dir, "flasher_args.json"), JSON.stringify({ flash_files: { "0x200000": file } }));
      await expect(loadImage(dir, undefined)).rejects.toThrow(
        `names ${JSON.stringify(file)} at 0x200000, which ${problem}; files are named by their path inside the build directory.`,
      );
    }
  });
});

describe("--part", () => {
  /** Writes `data` to `name` in a new directory and returns the directory. */
  const fileIn = (name: string, data: Uint8Array | string) => {
    const dir = tempDir("by-part-");
    writeFileSync(join(dir, name), data);
    return dir;
  };

  it("reads OFFSET=FILE, and refuses anything else", () => {
    expect(parsePartSpec("0x610000=data.bin")).toEqual({ offset: 0x610000, path: "data.bin" });
    expect(parsePartSpec("4096=a=b.bin")).toEqual({ offset: 4096, path: "a=b.bin" });
    expect(parsePartSpec("0x0=~/fw/boot.bin")).toEqual({ offset: 0, path: join(homedir(), "fw", "boot.bin") });
    expect(() => parsePartSpec("data.bin")).toThrow("--part takes OFFSET=FILE");
    expect(() => parsePartSpec("0x10000=")).toThrow("--part takes OFFSET=FILE");
    expect(() => parsePartSpec("ten=data.bin")).toThrow("Not a flash offset: ten.");
  });

  it("makes one part alone a .bin at its offset", async () => {
    const dir = fileIn("data.bin", "storage");
    const image = await loadImageWithParts(dir, undefined, undefined, [{ offset: 0x610000, path: "data.bin" }]);
    expect(image).toMatchObject({ kind: "bin", name: "data.bin", offset: 0x610000 });
  });

  it("puts several parts into one build directory, the partition table found by its magic", async () => {
    const dir = tempDir("by-parts-");
    writeFileSync(join(dir, "bootloader.bin"), Buffer.alloc(0x2000, 0x11));
    writeFileSync(join(dir, "ptable.bin"), partitionTable());
    writeFileSync(join(dir, "app.bin"), appImage());
    const image = await loadImageWithParts(dir, undefined, undefined, [
      { offset: 0x10000, path: "app.bin" },
      { offset: 0x1000, path: "bootloader.bin" },
      { offset: 0x8000, path: "ptable.bin" },
    ]);
    if (image.kind !== "build") throw new Error("expected a build");
    expect(image.parts.map((part) => [part.offset, part.name])).toEqual([
      [0x1000, "bootloader.bin"],
      [0x8000, "ptable.bin"],
      [0x10000, "app.bin"],
    ]);
    const args = JSON.parse(Buffer.from(image.files.get("flasher_args.json") ?? []).toString());
    expect(args.flash_files).toEqual({ "0x1000": "bootloader.bin", "0x8000": "ptable.bin", "0x10000": "app.bin" });
    expect(describeImage(image)).toBe("bootloader.bin at 0x1000, ptable.bin at 0x8000, app.bin at 0x10000");
    expect(partitionTableOf(image)).toEqual(PARTITIONS);
  });

  it("adds parts to a build directory, keeping its flasher_args.json and its partition table", async () => {
    const build = buildDir();
    const extra = fileIn("hello.bin", "storage image");
    const image = await loadImageWithParts(build, ".", undefined, [
      { offset: 0x110000, path: join(extra, "hello.bin") },
    ]);
    if (image.kind !== "build") throw new Error("expected a build");
    // The build already uploads a hello.bin, so the part's file is named after its offset.
    expect(image.parts.map((part) => [part.offset, part.name])).toEqual([
      [0x1000, "bootloader/bootloader.bin"],
      [0x8000, "partition_table/partition-table.bin"],
      [0x10000, "hello.bin"],
      [0x110000, "0x110000-hello.bin"],
    ]);
    const args = JSON.parse(Buffer.from(image.files.get("flasher_args.json") ?? []).toString());
    expect(args.write_flash_args).toContain("--flash_mode");
    expect(args.extra_esptool_args.chip).toBe("esp32");
    expect(image.chip).toBe("esp32");
    expect(image.partitionTable).toEqual({ offset: 0x8000, file: "partition_table/partition-table.bin" });
    expect(partitionTableOf(image)).toEqual(PARTITIONS);
  });

  it("names parts of the same file name after their offsets, and shows them by the paths given", async () => {
    const a = fileIn("app.bin", "first");
    const b = fileIn("app.bin", "second");
    const image = await loadImageWithParts(a, undefined, undefined, [
      { offset: 0x10000, path: "app.bin" },
      { offset: 0x200000, path: join(b, "app.bin") },
    ]);
    if (image.kind !== "build") throw new Error("expected a build");
    expect(image.parts.map((part) => part.name)).toEqual(["app.bin", "0x200000-app.bin"]);
    expect(describeImage(image)).toBe(`app.bin at 0x10000, ${join(b, "app.bin")} at 0x200000`);
  });

  it("refuses parts that share an erase sector, naming the files as given", async () => {
    const dir = tempDir("by-parts-");
    writeFileSync(join(dir, "a.bin"), Buffer.alloc(0x1800, 1));
    writeFileSync(join(dir, "b.bin"), Buffer.alloc(0x100, 2));
    await expect(
      loadImageWithParts(dir, undefined, undefined, [
        { offset: 0x0, path: "a.bin" },
        { offset: 0x1c00, path: "b.bin" },
      ]),
    ).rejects.toThrow("a.bin at 0x0 ends at 0x1800 and shares a 4 KB flash erase sector with b.bin at 0x1c00");
    await expect(
      loadImageWithParts(buildDir(), ".", undefined, [{ offset: 0x10000, path: join(dir, "b.bin") }]),
    ).rejects.toThrow("hello.bin at 0x10000 ends at 0x13000 and shares a 4 KB flash erase sector with");
  });

  it("refuses no image at all, an offset without IMAGE, and a file that is missing or empty", async () => {
    const dir = fileIn("empty.bin", "");
    await expect(loadImageWithParts(dir, undefined, undefined, [])).rejects.toThrow("Give an image");
    await expect(
      loadImageWithParts(dir, undefined, "0x10000", [{ offset: 0x10000, path: "empty.bin" }]),
    ).rejects.toThrow("The offset applies to a single .bin image");
    await expect(
      loadImageWithParts(dir, undefined, undefined, [{ offset: 0x10000, path: "missing.bin" }]),
    ).rejects.toThrow("missing.bin, the part at 0x10000, cannot be read");
    await expect(
      loadImageWithParts(dir, undefined, undefined, [{ offset: 0x10000, path: "empty.bin" }]),
    ).rejects.toThrow("empty.bin, the part at 0x10000, is an empty file.");
  });
});

describe("the size limit", () => {
  const LIMIT = MAX_FLASH_IMAGE_BYTES;
  const dir = tempDir("by-size-");
  const file = (name: string, size: number) => sparseFile(join(dir, name), size);
  file("half.bin", LIMIT / 2);
  const tooLarge = (size: number) => ({
    code: "payload_too_large",
    message: `The image is ${size} bytes, more than the 16777216 bytes the server accepts.`,
    details: { limit: LIMIT, size },
  });

  it("takes a .bin of exactly the server's limit and refuses one a byte larger", async () => {
    file("max.bin", LIMIT);
    file("over.bin", LIMIT + 1);
    expect(await loadImageWithParts(dir, "max.bin", "0x0", [])).toMatchObject({ kind: "bin" });
    await expect(loadImageWithParts(dir, "over.bin", "0x0", [])).rejects.toMatchObject(tooLarge(LIMIT + 1));
    await expect(
      loadImageWithParts(dir, undefined, undefined, [{ offset: 0, path: "over.bin" }]),
    ).rejects.toMatchObject(tooLarge(LIMIT + 1));
  });

  it("counts the parts together", async () => {
    file("rest.bin", LIMIT / 2 + 1);
    const parts = (second: string) => [
      { offset: 0, path: "half.bin" },
      { offset: LIMIT, path: second },
    ];
    expect(await loadImageWithParts(dir, undefined, undefined, parts("half.bin"))).toMatchObject({ kind: "build" });
    await expect(loadImageWithParts(dir, undefined, undefined, parts("rest.bin"))).rejects.toMatchObject(
      tooLarge(LIMIT + 1),
    );
  });

  it("refuses files too large to read by their size on disk, IMAGE and parts counted together", async () => {
    // readFile refuses more than 2 GiB with an error of its own, so this message shows that nothing was read.
    const huge = 3 * 1024 ** 3;
    file("huge.bin", huge);
    file("small.bin", 4096);
    const part = (path: string) => [{ offset: 0x400000, path }];
    await expect(loadImageWithParts(dir, "huge.bin", "0x0", [])).rejects.toMatchObject(tooLarge(huge));
    await expect(loadImageWithParts(dir, undefined, undefined, part("huge.bin"))).rejects.toMatchObject(tooLarge(huge));
    await expect(loadImageWithParts(dir, "small.bin", "0x0", part("huge.bin"))).rejects.toMatchObject(
      tooLarge(huge + 4096),
    );
    const build = join(dir, "build");
    mkdirSync(build);
    sparseFile(join(build, "app.bin"), huge);
    writeFileSync(join(build, "flasher_args.json"), JSON.stringify({ flash_files: { "0x10000": "app.bin" } }));
    await expect(loadImageWithParts(dir, "build", undefined, part("small.bin"))).rejects.toMatchObject(
      tooLarge(huge + 4096),
    );
  });

  it.skipIf(process.platform === "win32")(
    "counts what it read from a pipe, whose size is not known before",
    async () => {
      const pipe = join(dir, "pipe");
      execFileSync("mkfifo", [pipe]);
      const [refused] = await Promise.allSettled([
        loadImageWithParts(dir, "pipe", "0x0", [{ offset: LIMIT, path: "half.bin" }]),
        writeFile(pipe, new Uint8Array(LIMIT / 2 + 1)),
      ]);
      expect(refused).toMatchObject({ status: "rejected", reason: tooLarge(LIMIT + 1) });
    },
  );

  it.skipIf(process.platform === "win32")("reads an image from a pipe byte for byte", async () => {
    const pipe = join(dir, "bytes");
    execFileSync("mkfifo", [pipe]);
    // Several reads long, each with bytes of its own.
    const data = randomBytes(300_000);
    const [image] = await Promise.all([loadImageWithParts(dir, "bytes", "0x0", []), writeFile(pipe, data)]);
    if (image.kind !== "bin") throw new Error("expected a .bin");
    expect(data.equals(image.data)).toBe(true);
  });

  it.skipIf(process.platform === "win32")("stops reading IMAGE, a part or a build file that never ends", async () => {
    const endless = { code: "payload_too_large", details: { limit: LIMIT } };
    const zeros = [{ offset: 0, path: "/dev/zero" }];
    const image = await loadImageWithParts(dir, "/dev/zero", "0x0", []).catch((error: unknown) => error);
    expect(image).toMatchObject({
      ...endless,
      message: "The image is more than the 16777216 bytes the server accepts.",
    });
    await expect(loadImageWithParts(dir, undefined, undefined, zeros)).rejects.toMatchObject(endless);
    const build = join(dir, "endless");
    mkdirSync(build);
    symlinkSync("/dev/zero", join(build, "app.bin"));
    writeFileSync(join(build, "flasher_args.json"), JSON.stringify({ flash_files: { "0x10000": "app.bin" } }));
    await expect(loadImageWithParts(dir, "endless", undefined, [])).rejects.toMatchObject(endless);
  });

  it.skipIf(process.platform === "win32")(
    "exits after refusing a pipe that passes the limit and stays open",
    async () => {
      const pipe = join(dir, "open");
      execFileSync("mkfifo", [pipe]);
      const script = `import { loadImageWithParts } from ${JSON.stringify(new URL("../src/image.ts", import.meta.url).href)};
      await loadImageWithParts("/", ${JSON.stringify(pipe)}, "0x0", []).catch((error) => console.log(error.code));`;
      const child = spawn(process.execPath, ["--input-type=module", "-e", script], {
        stdio: ["ignore", "pipe", "inherit"],
      });
      let printed = "";
      child.stdout.on("data", (chunk) => {
        printed += chunk;
      });
      const exited = once(child, "close");
      // Never ended: a read still pending in the child would keep it from exiting.
      const writer = createWriteStream(pipe);
      writer.on("error", () => {});
      try {
        writer.write(new Uint8Array(LIMIT + 1));
        expect(await Promise.race([exited, sleep(10_000, "still running")])).toEqual([0, null]);
        expect(printed).toBe("payload_too_large\n");
      } finally {
        writer.destroy();
        child.kill("SIGKILL");
      }
    },
    15_000,
  );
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

  it("sends the table along when the image writes firmware into an erased partition", async () => {
    const cold = coldPartitions(PARTITIONS);
    const build = buildDir();
    const parts = [{ offset: 0x110000, path: appFile() }];
    const merged = Buffer.alloc(0x111000, 0xff);
    Buffer.from(partitionTable()).copy(merged, 0x8000);
    Buffer.from(appImage()).copy(merged, 0x110000);
    const fromTable = { offset: 0x8000, name: "table.bin", data: merged.subarray(0x8000) };
    const images: LocalImage[] = [
      await loadImageWithParts(build, ".", undefined, parts),
      {
        kind: "build",
        files: new Map([[fromTable.name, fromTable.data]]),
        parts: [fromTable],
        chip: null,
        partitionTable: { offset: fromTable.offset, file: fromTable.name },
      },
      { kind: "bin", name: "merged.bin", offset: 0, data: merged },
      { kind: "bin", name: "from-table.bin", offset: 0x8000, data: merged.subarray(0x8000) },
    ];
    for (const image of images) {
      const erase = coldImage(image, cold);
      if (erase.kind !== "build") throw new Error("expected a build");
      expect(erase.parts.map((part) => part.offset)).toEqual([0x8000, 0x9000, 0xf000, 0x110000]);
      expect(erase.parts[0]?.name).toBe("by-cold/partition-table.bin");
      expect(erase.parts[0]?.data.length).toBe(0xc00);
      expect(parsePartitionTable(erase.parts[0]?.data ?? new Uint8Array())).toEqual(PARTITIONS);
      expect(erase.parts[3]?.data[0]).toBe(0xe9);
    }
    const plain = coldImage(await loadImageWithParts(build, ".", undefined, []), cold);
    expect(plain.kind === "build" && plain.parts.map((part) => part.offset)).toEqual([0x9000, 0xf000, 0x110000]);
  });
});

it("puts the text fields of a flash before its files, so the server knows the board while they arrive", () => {
  const bin = { kind: "bin", name: "app.bin", offset: 0x10000, data: appImage() } as const;
  expect([...imageForm(bin, { board: "c6-a1b2c3" }).keys()]).toEqual(["board", "image", "offset"]);
});
