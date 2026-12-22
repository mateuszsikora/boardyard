import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { BoardyardError } from "@boardyard/shared";
import { describe, expect, it } from "vitest";
import {
  FLASHER_ARGS,
  hasSecureBootV2Signature,
  type ImagePolicy,
  imageFromBin,
  imageFromBuild,
  parseFlasherArgs,
  parseOffset,
} from "../../../src/drivers/esp/image.ts";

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
