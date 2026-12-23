import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { BoardyardError } from "@boardyard/shared";
import { describe, expect, it } from "vitest";
import {
  FLASHER_ARGS,
  hasSecureBootV2Signature,
  type ImagePolicy,
  imageChip,
  imageFromBin,
  imageFromBuild,
  parseFlasherArgs,
  parseOffset,
} from "../../../src/drivers/esp/image.ts";
import { partitionTable } from "../../cleanup/helpers.ts";

const images = join(dirname(fileURLToPath(import.meta.url)), "../../fixtures/images");
const read = (name: string) => new Uint8Array(readFileSync(join(images, name)));

/** Every file of the fixture build directory, by its path inside it, as an upload carries them. */
function buildUpload(): Map<string, Uint8Array> {
  const root = join(images, "build");
  const files = new Map<string, Uint8Array>();
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const path = join(dir, name);
      if (statSync(path).isDirectory()) walk(path);
      else files.set(relative(root, path), new Uint8Array(readFileSync(path)));
    }
  };
  walk(root);
  return files;
}

const MB = 1024 * 1024;
const policy: ImagePolicy = { flashSize: 4 * MB, chip: "esp32c6", efuseWritable: false };

function rejection(run: () => unknown): BoardyardError {
  try {
    run();
  } catch (error) {
    if (error instanceof BoardyardError) return error;
    throw error;
  }
  throw new Error("expected a BoardyardError");
}

describe("flasher_args.json", () => {
  it("gives the offsets and files of an ESP-IDF build directory, ordered by offset", () => {
    const args = parseFlasherArgs(readFileSync(join(images, "build", FLASHER_ARGS), "utf8"));
    expect(args).toEqual({
      files: [
        { offset: 0x0, file: "bootloader/bootloader.bin", encrypted: false },
        { offset: 0x8000, file: "partition_table/partition-table.bin", encrypted: false },
        { offset: 0x10000, file: "hello_world.bin", encrypted: false },
      ],
      chip: "esp32c6",
      encrypt: false,
    });
  });

  it("builds the image from the upload: each file at its offset", () => {
    const upload = buildUpload();
    const image = imageFromBuild(upload, policy);
    expect(image.chip).toBe("esp32c6");
    expect(image.parts.map((part) => [part.offset, part.data.length])).toEqual([
      [0x0, 1024],
      [0x8000, 3072],
      [0x10000, 2048],
    ]);
    expect(image.parts[2]?.data).toBe(upload.get("hello_world.bin"));
  });

  it("accepts paths written with ./ or backslashes", () => {
    const upload = new Map([...buildUpload()].map(([path, data]) => [`./${path.replace(/\//g, "\\")}`, data]));
    expect(imageFromBuild(upload, policy).parts).toHaveLength(3);
  });

  it("rejects a flasher_args.json that names a file missing from the upload, saying which", () => {
    const upload = buildUpload();
    upload.delete("partition_table/partition-table.bin");
    const error = rejection(() => imageFromBuild(upload, policy));
    expect(error.code).toBe("invalid_request");
    expect(error.message).toBe(
      "flasher_args.json names partition_table/partition-table.bin at 0x8000, which the upload does not contain.",
    );
    expect(error.details).toEqual({ file: "partition_table/partition-table.bin", offset: 0x8000 });
  });

  it("rejects an upload without flasher_args.json, and one that is not ESP-IDF's", () => {
    const upload = buildUpload();
    upload.delete(FLASHER_ARGS);
    expect(rejection(() => imageFromBuild(upload, policy)).message).toBe("The upload has no flasher_args.json.");
    expect(() => parseFlasherArgs("{")).toThrow(/^flasher_args.json is not valid JSON: /);
    expect(() => parseFlasherArgs("[]")).toThrow("flasher_args.json is not a JSON object.");
    expect(() => parseFlasherArgs("{}")).toThrow("flasher_args.json has no flash_files object.");
    expect(() => parseFlasherArgs('{"flash_files": {}}')).toThrow("flasher_args.json lists no files in flash_files.");
    expect(() => parseFlasherArgs('{"flash_files": {"app": "a.bin"}}')).toThrow(
      'flasher_args.json lists a file at "app", which is not an offset.',
    );
    expect(() => parseFlasherArgs('{"flash_files": {"0x0": 1}}')).toThrow(
      "flasher_args.json lists no file name at offset 0x0.",
    );
  });

  it("refuses a build for another chip", () => {
    const error = rejection(() => imageFromBuild(buildUpload(), { ...policy, chip: "esp32s3" }));
    expect(error.code).toBe("invalid_request");
    expect(error.message).toBe("The build is for esp32c6, and the board is an esp32s3.");
    expect(error.hint).toBe("Build for esp32s3 (idf.py set-target esp32s3), or lease an esp32c6 board for this build.");
  });
});

/** An ESP image header for the chip with `chipId`, then filler; the first 16 bytes are those of a real ESP32-C6 app. */
function espImage(chipId: number, size = 4096): Uint8Array {
  const data = Buffer.alloc(size, 0x5a);
  Buffer.from("e905021036038040ee0000000d000000000000ffff000000", "hex").copy(data);
  data.writeUInt16LE(chipId, 12);
  return new Uint8Array(data);
}

describe("the chip in the header of an ESP image", () => {
  it.each([
    [0, "esp32"],
    [2, "esp32s2"],
    [5, "esp32c3"],
    [9, "esp32s3"],
    [12, "esp32c2"],
    [13, "esp32c6"],
    [16, "esp32h2"],
    [18, "esp32p4"],
    [20, "esp32c61"],
    [23, "esp32c5"],
    [25, "esp32h21"],
    [28, "esp32h4"],
    [31, "esp32e22"],
    [32, "esp32s31"],
  ])("reads chip ID %i as %s", (id, chip) => {
    expect(imageChip(espImage(id))).toBe(chip);
  });

  it.each([
    ["an application", 0x10000],
    ["a bootloader", 0x0],
  ])("refuses %s .bin for another chip, on an eFuse-writable board too", (_, offset) => {
    for (const efuseWritable of [false, true]) {
      const error = rejection(() =>
        imageFromBin(espImage(13), offset, { ...policy, chip: "esp32s3", efuseWritable }, "app.bin"),
      );
      expect(error.code).toBe("invalid_request");
      expect(error.message).toBe("The build is for esp32c6, and the board is an esp32s3.");
      expect(error.hint).toBe(
        "Build for esp32s3 (idf.py set-target esp32s3), or lease an esp32c6 board for this build.",
      );
      expect(error.details).toEqual({ buildChip: "esp32c6", boardChip: "esp32s3", file: "app.bin" });
    }
  });

  it("takes an image for the board's chip, and any image when the chip is unknown", () => {
    expect(imageFromBin(espImage(13), 0x10000, policy, "app.bin").parts).toHaveLength(1);
    expect(imageFromBin(espImage(9), 0x10000, { ...policy, chip: null }, "app.bin").parts).toHaveLength(1);
  });

  /** The fixture build with the files in `files` replaced, and with `chip` in flasher_args.json (null: none). */
  function build(chip: string | null, files: Record<string, Uint8Array>): Map<string, Uint8Array> {
    const args = JSON.parse(readFileSync(join(images, "build", FLASHER_ARGS), "utf8")) as Record<string, unknown>;
    args.extra_esptool_args = chip === null ? {} : { chip };
    const upload = buildUpload().set(FLASHER_ARGS, new TextEncoder().encode(JSON.stringify(args)));
    for (const [name, data] of Object.entries(files)) upload.set(name, data);
    return upload;
  }
  const [bootloader, app] = ["bootloader/bootloader.bin", "hello_world.bin"];

  it("refuses files that are all for another chip like a build for it, naming the first in details", () => {
    const upload = build(null, { [bootloader]: espImage(9, 1024), [app]: espImage(9) });
    const error = rejection(() => imageFromBuild(upload, policy));
    expect(error.message).toBe("The build is for esp32s3, and the board is an esp32c6.");
    expect(error.hint).toBe("Build for esp32c6 (idf.py set-target esp32c6), or lease an esp32s3 board for this build.");
    expect(error.details).toEqual({ buildChip: "esp32s3", boardChip: "esp32c6", file: bootloader });
  });

  it.each([
    ["esp32c6", app, "esp32s3"],
    ["esp32s3", bootloader, "esp32c6"],
    ["esp32c3", bootloader, "esp32c6"],
  ])("names the wrong file of a mixed build on an %s, and suggests no other board", (boardChip, file, chip) => {
    const upload = build("esp32c6", { [bootloader]: espImage(13, 1024), [app]: espImage(9) });
    const error = rejection(() => imageFromBuild(upload, { ...policy, chip: boardChip }));
    expect(error.code).toBe("invalid_request");
    expect(error.message).toBe(`${file} is built for ${chip}, and the board is an ${boardChip}.`);
    expect(error.hint).toBe(
      `The image mixes builds for esp32c6 and esp32s3: build all of it for ${boardChip} (idf.py set-target ${boardChip}).`,
    );
    expect(error.details).toEqual({ buildChip: chip, boardChip, file });
  });

  it("suggests no other board when only flasher_args.json names another chip than the files", () => {
    const upload = build("esp32c6", { [app]: espImage(9) });
    const error = rejection(() => imageFromBuild(upload, { ...policy, chip: "esp32s3" }));
    expect(error.message).toBe("The build is for esp32c6, and the board is an esp32s3.");
    expect(error.hint).toMatch(/^The image mixes builds for esp32c6 and esp32s3: /);
    expect(error.details).toEqual({ buildChip: "esp32c6", boardChip: "esp32s3" });
  });

  it.each([
    [0, "esp32", 0x1000],
    [23, "esp32c5", 0x2000],
  ])("finds the bootloader of a merged image after its padding (chip ID %i, %s, at %i)", (id, chip, start) => {
    const merged = new Uint8Array(0x11000).fill(0xff);
    merged.set(espImage(id), start);
    expect(rejection(() => imageFromBin(merged, 0, policy, "merged.bin"))).toMatchObject({
      message: `The build is for ${chip}, and the board is an esp32c6.`,
      details: { buildChip: chip, boardChip: "esp32c6", file: "merged.bin" },
    });
    expect(imageFromBin(merged, 0, { ...policy, chip }, "merged.bin").parts).toHaveLength(1);
    // Elsewhere in flash the same bytes are data, not a merged image.
    expect(imageFromBin(merged, 0x20000, policy, "data.bin").parts).toHaveLength(1);
  });

  describe("firmware for a coprocessor in a data partition", () => {
    // The layout of esp-hosted's coprocessor_ota example: an ESP32-P4 that keeps its ESP32-C6's firmware in slave_fw.
    const table = (type: number) =>
      partitionTable([
        { label: "nvs", type: 1, subtype: 2, offset: 0x9000, size: 0x6000 },
        { label: "factory", type: 0, subtype: 0, offset: 0x10000, size: 0x200000 },
        { label: "slave_fw", type, subtype: 0x40, offset: 0x5f0000, size: 0x10000 },
      ]);
    const p4: ImagePolicy = { flashSize: 16 * MB, chip: "esp32p4", efuseWritable: false };
    const flash = (files: [offset: number, name: string, data: Uint8Array][], board = p4) => {
      const args = { flash_files: Object.fromEntries(files.map(([offset, name]) => [offset, name])) };
      const upload = new Map(files.map(([, name, data]) => [name, data]));
      return imageFromBuild(upload.set(FLASHER_ARGS, new TextEncoder().encode(JSON.stringify(args))), board);
    };
    const boot: [number, string, Uint8Array] = [0x2000, "bootloader.bin", espImage(18)];
    const main: [number, string, Uint8Array] = [0x10000, "app.bin", espImage(18)];
    const slave: [number, string, Uint8Array] = [0x5f0000, "slave_fw.bin", espImage(13)];
    const stored = "To store firmware for another chip in a data partition, flash the board's partition table with it";

    it.each([
      ["data", 0x01],
      ["project-defined", 0x40],
    ])("takes it in a %s partition of the upload's table", (_, type) => {
      expect(flash([boot, [0x8000, "table.bin", table(type)], main, slave]).parts).toHaveLength(4);
      expect(flash([[0x8000, "table.bin", table(type)], slave]).parts).toHaveLength(2);
      expect(flash([boot, [0xf000, "moved.bin", table(type)], main, slave]).parts).toHaveLength(4);
    });

    it("finds the table inside a merged image", () => {
      const merged = new Uint8Array(0x11000).fill(0xff);
      merged.set(espImage(18), 0x2000);
      merged.set(table(1), 0x8000);
      merged.set(espImage(18), 0x10000);
      expect(flash([[0, "merged.bin", merged], slave]).parts).toHaveLength(2);
    });

    it("still refuses it in an app partition, and past the end of the data partition", () => {
      expect(rejection(() => flash([boot, [0x8000, "table.bin", table(0)], main, slave])).message).toBe(
        "slave_fw.bin is built for esp32c6, and the board is an esp32p4.",
      );
      const long: [number, string, Uint8Array] = [0x5f0000, "slave_fw.bin", espImage(13, 0x10001)];
      const error = rejection(() => flash([boot, [0x8000, "table.bin", table(1)], main, long]));
      expect(error.details).toMatchObject({ file: "slave_fw.bin" });
      expect(error.hint).not.toContain(stored);
    });

    it("still refuses the board's own files for another chip", () => {
      const files = [boot, [0x8000, "table.bin", table(1)], main, slave] as [number, string, Uint8Array][];
      const error = rejection(() => flash(files, { ...p4, chip: "esp32s3" }));
      expect(error.message).toBe("The build is for esp32p4, and the board is an esp32s3.");
      expect(error.details).toMatchObject({ file: "bootloader.bin" });
    });

    it("says how to store it when the upload has no table", () => {
      expect(rejection(() => imageFromBin(slave[2], 0x5f0000, p4, "slave_fw.bin")).hint).toBe(
        `Build for esp32p4 (idf.py set-target esp32p4), or lease an esp32c6 board for this build. ${stored}, e.g. --part 0x8000=partition-table.bin (parts of the MCP tool flash).`,
      );
      expect(rejection(() => flash([boot, main, slave])).hint).toContain(stored);
      // A project that moves its application can have a large data partition right after the table.
      expect(rejection(() => imageFromBin(slave[2], 0x9000, p4, "slave_fw.bin")).hint).toContain(stored);
      for (const offset of [0x0, 0x1000, 0x2000, 0x10000]) {
        expect(rejection(() => imageFromBin(slave[2], offset, p4, "app.bin")).hint).not.toContain(stored);
      }
    });
  });

  it("takes a file of 0xFF at 0x0", () => {
    for (const size of [16, 0x4000]) {
      expect(imageFromBin(new Uint8Array(size).fill(0xff), 0, policy, "blank.bin").parts).toHaveLength(1);
    }
  });

  it("leaves files that are not ESP images, and chip IDs it does not know, unchecked", () => {
    const changed = (index: number, value: number) => {
      const data = espImage(9);
      data[index] = value;
      return data;
    };
    const files = {
      "another first byte": changed(0, 0xff),
      "no segments": changed(1, 0),
      "17 segments": changed(1, 17),
      "an unknown chip ID": espImage(0xffff),
      "shorter than a header": espImage(9).subarray(0, 23),
    };
    for (const [name, data] of Object.entries(files)) {
      expect(imageChip(data), name).toBeNull();
      expect(imageFromBin(data, 0x10000, policy, name).parts, name).toHaveLength(1);
    }
  });

  it("reads the header of a view into a larger buffer", () => {
    const buffer = new Uint8Array(5000);
    buffer.set(espImage(9), 100);
    expect(imageChip(buffer.subarray(100))).toBe("esp32s3");
  });
});

describe("protection against images that burn eFuses", () => {
  it("rejects a flasher_args.json with an encrypted entry with image_rejected, not retryable", () => {
    const upload = buildUpload();
    upload.set(FLASHER_ARGS, read("flasher_args-encrypted.json"));
    const error = rejection(() => imageFromBuild(upload, policy));
    expect(error.code).toBe("image_rejected");
    expect(error.retryable).toBe(false);
    expect(error.reason).toBe("flash_encryption");
    expect(error.message).toBe(
      "flasher_args.json marks bootloader/bootloader.bin as encrypted: the build enables flash encryption, which burns eFuses.",
    );
  });

  it("rejects write_flash_args with --encrypt", () => {
    const args = JSON.parse(readFileSync(join(images, "build", FLASHER_ARGS), "utf8")) as Record<string, unknown>;
    args.write_flash_args = ["--flash_mode", "dio", "--encrypt"];
    const upload = buildUpload();
    upload.set(FLASHER_ARGS, new TextEncoder().encode(JSON.stringify(args)));
    expect(parseFlasherArgs(JSON.stringify(args)).encrypt).toBe(true);
    expect(rejection(() => imageFromBuild(upload, policy)).message).toBe(
      "flasher_args.json asks esptool to encrypt: the build enables flash encryption, which burns eFuses.",
    );
  });

  it.each([
    ["signed-app-rsa.bin", "RSA"],
    ["signed-app-ecdsa.bin", "ECDSA"],
  ])("rejects an image ending in a Secure Boot v2 signature block (%s, %s)", (file) => {
    const data = read(file);
    expect(hasSecureBootV2Signature(data)).toBe(true);
    const error = rejection(() => imageFromBin(data, 0x10000, policy, file));
    expect(error.code).toBe("image_rejected");
    expect(error.retryable).toBe(false);
    expect(error.reason).toBe("secure_boot");
    expect(error.message).toBe(
      `${file} ends in a Secure Boot v2 signature block: the build enables secure boot, which burns eFuses.`,
    );
  });

  it.each([1, 2])("rejects a valid signature in slot %i after a block with a bad CRC", (slot) => {
    const data = read("signed-app-rsa.bin");
    const sector = data.subarray(data.length - 4096);
    sector.copyWithin(slot * 1216, 0, 1216);
    sector[1196] = (sector[1196] ?? 0) ^ 0xff;
    expect(rejection(() => imageFromBin(data, 0, policy, "app.bin"))).toMatchObject({
      code: "image_rejected",
      reason: "secure_boot",
    });
  });

  it("checks the final signature sector even when the data before it is unaligned", () => {
    const data = read("signed-app-ecdsa.bin").subarray(1);
    expect(rejection(() => imageFromBin(data, 0, policy, "app.bin"))).toMatchObject({
      code: "image_rejected",
      reason: "secure_boot",
    });
  });

  it("rejects a signed file inside a build directory", () => {
    const upload = buildUpload();
    upload.set("hello_world.bin", read("signed-app-rsa.bin"));
    expect(rejection(() => imageFromBuild(upload, policy)).message).toMatch(/^hello_world.bin ends in a Secure Boot/);
  });

  it("takes a block without a valid CRC for data, and a plain .bin as is", () => {
    const tampered = read("signed-app-rsa.bin");
    tampered[tampered.length - 4096 + 10] = (tampered[tampered.length - 4096 + 10] ?? 0) ^ 0xff;
    expect(hasSecureBootV2Signature(tampered)).toBe(false);
    expect(hasSecureBootV2Signature(read("unsigned-app.bin"))).toBe(false);
    expect(hasSecureBootV2Signature(new Uint8Array(4096))).toBe(false);
    const image = imageFromBin(read("unsigned-app.bin"), 0x10000, policy, "unsigned-app.bin");
    expect(image).toEqual({ parts: [{ offset: 0x10000, data: read("unsigned-app.bin") }], chip: null });
  });

  it("lets a board with efuse_writable have them", () => {
    const writable = { ...policy, efuseWritable: true };
    expect(imageFromBin(read("signed-app-rsa.bin"), 0x10000, writable, "app.bin").parts).toHaveLength(1);
    const upload = buildUpload();
    upload.set(FLASHER_ARGS, read("flasher_args-encrypted.json"));
    expect(imageFromBuild(upload, writable).parts).toHaveLength(3);
  });
});

describe("size and offsets", () => {
  it("rejects an image over the size limit with payload_too_large and the limit", () => {
    const error = rejection(() => imageFromBin(new Uint8Array(2048), 0, { ...policy, maxBytes: 1024 }, "app.bin"));
    expect(error.code).toBe("payload_too_large");
    expect(error.details).toEqual({ limit: 1024, size: 2048 });
    expect(error.message).toBe("The image is 2048 bytes, more than the 1024 bytes the server accepts.");
    expect(() => imageFromBin(new Uint8Array(16 * MB + 1), 0, { ...policy, flashSize: null }, "app.bin")).toThrow(
      "more than the 16777216 bytes",
    );
  });

  it("rejects a part that ends past the board's flash, and takes one that fills it", () => {
    const error = rejection(() => imageFromBin(new Uint8Array(0x20000), 0x3f0000, policy, "app.bin"));
    expect(error.code).toBe("invalid_request");
    expect(error.message).toBe("app.bin at 0x3f0000 ends at 0x410000, past the end of the board's 4 MB flash.");
    expect(imageFromBin(new Uint8Array(0x10000), 0x3f0000, policy, "app.bin").parts).toHaveLength(1);
    expect(
      imageFromBin(new Uint8Array(0x20000), 0x3f0000, { ...policy, flashSize: null }, "app.bin").parts,
    ).toHaveLength(1);
  });

  it("enforces the last 32-bit address even when flash size is unknown", () => {
    const unknownSize = { ...policy, flashSize: null };
    const atLastAddress = (length: number) => imageFromBin(new Uint8Array(length), 0xffffffff, unknownSize, "app.bin");
    expect(atLastAddress(1).parts).toHaveLength(1);
    expect(rejection(() => atLastAddress(2))).toMatchObject({
      code: "invalid_request",
      details: { file: "app.bin", offset: 0xffffffff, end: 0x100000001 },
    });
  });

  it("preserves raw data starting with a colon in either upload format", () => {
    const data = Uint8Array.of(0x3a, 0xff, 0, 0x7f);
    const expected = { offset: 0x10000, data };
    expect(imageFromBin(data, expected.offset, policy, "app.bin").parts).toEqual([expected]);
    const upload = buildUpload();
    upload.set("hello_world.bin", data);
    expect(imageFromBuild(upload, policy).parts).toContainEqual(expected);
  });

  it("rejects Intel HEX in a .bin or a build part even on an eFuse-writable board", () => {
    const data = new TextEncoder().encode(":010000005AA5\n:00000001FF\n");
    const name = "hello_world.bin";
    const writable = { ...policy, efuseWritable: true };
    const upload = buildUpload();
    upload.set(name, data);
    for (const run of [() => imageFromBin(data, 0x10000, writable, name), () => imageFromBuild(upload, writable)]) {
      expect(rejection(run)).toMatchObject({ code: "invalid_request", details: { file: name } });
    }
  });

  it("allows adjacent parts only when they occupy separate erase sectors", () => {
    const upload = new Map([
      ["a.bin", new Uint8Array(16)],
      ["b.bin", new Uint8Array(16)],
    ]);
    const placeParts = (first: number, second: number) => {
      upload.set(
        FLASHER_ARGS,
        new TextEncoder().encode(JSON.stringify({ flash_files: { [first]: "a.bin", [second]: "b.bin" } })),
      );
      return imageFromBuild(upload, policy);
    };
    expect(rejection(() => placeParts(0x1000, 0x1010))).toMatchObject({ code: "invalid_request" });
    expect(placeParts(0x1ff0, 0x2000).parts).toHaveLength(2);
  });

  it("rejects overlapping parts, empty parts and offsets that are not offsets", () => {
    const args = {
      flash_files: { "0x0": "a.bin", "0x800": "b.bin" },
      extra_esptool_args: { chip: "esp32c6" },
    };
    const upload = new Map([
      [FLASHER_ARGS, new TextEncoder().encode(JSON.stringify(args))],
      ["a.bin", new Uint8Array(4096)],
      ["b.bin", new Uint8Array(16)],
    ]);
    expect(rejection(() => imageFromBuild(upload, policy)).message).toBe(
      "a.bin at 0x0 shares a flash erase sector with b.bin at 0x800.",
    );
    upload.set("b.bin", new Uint8Array(0));
    expect(rejection(() => imageFromBuild(upload, policy)).message).toBe("b.bin is empty.");
    expect(rejection(() => imageFromBin(new Uint8Array(1), -1, policy, "app.bin")).message).toBe(
      "The offset -1 is not a flash offset.",
    );
    expect(
      rejection(() => imageFromBin(new Uint8Array(1), 2 ** 32, { ...policy, flashSize: null }, "app.bin")).message,
    ).toBe("The offset 4294967296 is not a flash offset.");
    expect(() => parseFlasherArgs('{"flash_files": {"0x10000000000": "a.bin"}}')).toThrow(
      'flasher_args.json lists a file at "0x10000000000", which is not an offset.',
    );
  });

  it("parses offsets in hex and decimal", () => {
    expect(parseOffset("0x10000")).toBe(0x10000);
    expect(parseOffset(" 0X8000 ")).toBe(0x8000);
    expect(parseOffset("4096")).toBe(4096);
    expect(parseOffset(4096)).toBe(4096);
    expect(parseOffset("0xffffffff")).toBe(0xffffffff);
    expect(parseOffset("0x100000000")).toBeNull();
    expect(parseOffset(2 ** 32)).toBeNull();
    expect(parseOffset("1e3")).toBeNull();
    expect(parseOffset("0x")).toBeNull();
    expect(parseOffset(-1)).toBeNull();
    expect(parseOffset(null)).toBeNull();
  });
});
