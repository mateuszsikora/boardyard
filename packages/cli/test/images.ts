// Images for the `by` tests: an ESP-IDF application image, and a build directory with a partition table that has
// nvs, phy_init and a SPIFFS partition.

import { mkdirSync, truncateSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { MAX_FLASH_IMAGE_BYTES } from "@boardyard/shared";
import { NVS_OFFSET, tempDir } from "./helpers.ts";

/** An application image: the image header's magic, then esp_app_desc_t's magic word at byte 32. */
export function appImage(size = 4096): Uint8Array<ArrayBuffer> {
  const data = Buffer.alloc(size, 0x5a);
  data[0] = 0xe9;
  data.writeUInt32LE(0xabcd5432, 32);
  return data;
}

export type PartitionSpec = { label: string; type: number; subtype: number; offset: number; size: number };

export const PARTITIONS: PartitionSpec[] = [
  { label: "nvs", type: 0x01, subtype: 0x02, offset: NVS_OFFSET, size: 0x6000 },
  { label: "phy_init", type: 0x01, subtype: 0x01, offset: 0xf000, size: 0x1000 },
  { label: "factory", type: 0x00, subtype: 0x00, offset: 0x10000, size: 0x100000 },
  { label: "storage", type: 0x01, subtype: 0x82, offset: 0x110000, size: 0x10000 },
];

/** A partition table as ESP-IDF's gen_esp32part.py writes it, without the MD5 entry, padded with 0xFF. */
export function partitionTable(partitions: PartitionSpec[] = PARTITIONS): Uint8Array<ArrayBuffer> {
  const data = Buffer.alloc(0xc00, 0xff);
  partitions.forEach((partition, i) => {
    const at = i * 32;
    data.writeUInt16LE(0x50aa, at);
    data.writeUInt8(partition.type, at + 2);
    data.writeUInt8(partition.subtype, at + 3);
    data.writeUInt32LE(partition.offset, at + 4);
    data.writeUInt32LE(partition.size, at + 8);
    data.fill(0, at + 12, at + 28);
    data.write(partition.label, at + 12, "latin1");
    data.writeUInt32LE(0, at + 28);
  });
  return data;
}

/** An ESP32 build directory: bootloader at 0x1000, partition table at 0x8000, application at 0x10000. */
export function buildDir(partitions: PartitionSpec[] = PARTITIONS): string {
  const dir = tempDir("by-build-");
  mkdirSync(join(dir, "bootloader"));
  mkdirSync(join(dir, "partition_table"));
  const bootloader = Buffer.alloc(0x2000, 0x11);
  bootloader[0] = 0xe9;
  writeFileSync(join(dir, "bootloader", "bootloader.bin"), bootloader);
  writeFileSync(join(dir, "partition_table", "partition-table.bin"), partitionTable(partitions));
  writeFileSync(join(dir, "hello.bin"), appImage(0x3000));
  writeFileSync(
    join(dir, "flasher_args.json"),
    JSON.stringify({
      write_flash_args: ["--flash_mode", "dio", "--flash_size", "4MB", "--flash_freq", "40m"],
      flash_files: {
        "0x1000": "bootloader/bootloader.bin",
        "0x8000": "partition_table/partition-table.bin",
        "0x10000": "hello.bin",
      },
      bootloader: { offset: "0x1000", file: "bootloader/bootloader.bin", encrypted: "false" },
      "partition-table": { offset: "0x8000", file: "partition_table/partition-table.bin", encrypted: "false" },
      app: { offset: "0x10000", file: "hello.bin", encrypted: "false" },
      extra_esptool_args: { after: "hard_reset", before: "default_reset", stub: true, chip: "esp32" },
    }),
  );
  return dir;
}

/** Writes an application image to a temporary `fw.bin` and returns its path. */
export function appFile(): string {
  const path = join(tempDir("by-fw-"), "fw.bin");
  writeFileSync(path, appImage());
  return path;
}

/** Writes `path` as `size` zero bytes that take no space on the disk (a sparse file): the tests' files stay behind. */
export function sparseFile(path: string, size: number): void {
  writeFileSync(path, "");
  truncateSync(path, size);
}

/** A `.bin` one byte larger than the 16 MiB the server accepts. */
export function oversizedFile(): string {
  const path = join(tempDir("by-big-"), "big.bin");
  sparseFile(path, MAX_FLASH_IMAGE_BYTES + 1);
  return path;
}

/** A merged ESP32 image written at 0x0: bootloader at 0x1000, partition table at 0x8000, application at 0x10000. */
export function mergedFile(): string {
  const data = Buffer.alloc(0x13000, 0xff);
  const bootloader = Buffer.alloc(0x2000, 0x11);
  bootloader[0] = 0xe9;
  bootloader.copy(data, 0x1000);
  Buffer.from(partitionTable()).copy(data, 0x8000);
  Buffer.from(appImage(0x3000)).copy(data, 0x10000);
  const path = join(tempDir("by-fw-"), "merged.bin");
  writeFileSync(path, data);
  return path;
}
