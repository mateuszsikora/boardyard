// The counter firmware of the seven-board recording test (plan U35, R32; test/perf/seven-boards.md).
//
// It prints the banner `BOARDYARD-COUNTER v1 <chip> baud 921600` at 115200 baud, switches UART0 to 921600 and then
// sends counter lines for as long as it runs, on UART0 and, on a chip with USB-Serial/JTAG, on that too. Each line
// is 24 bytes:
//
//   CNT <seq: 10 decimal digits> <check: 8 lowercase hex digits>\n
//
// where seq counts from 0 on each interface and check is (seq * 2654435761) mod 2^32, so a corrupted digit is caught.
// test/perf/check-log-integrity.ts checks a recorded log against this format.
//
// UART0 runs at the full 921600 baud: the writer keeps the UART driver's ring buffer filled, so the line rate is the
// baud rate (92160 bytes/s with 8N1). USB-Serial/JTAG has no baud rate and is faster, so its writer is paced to the same
// 92160 bytes/s; the driver blocks it while the host does not read, so nothing is dropped on the board's side.

#include <inttypes.h>
#include <stdio.h>
#include <string.h>

#include "driver/uart.h"
#include "esp_timer.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include "sdkconfig.h"
#include "soc/soc_caps.h"
#if SOC_USB_SERIAL_JTAG_SUPPORTED
#include "driver/usb_serial_jtag.h"
#endif

// The rate UART0 switches to; build.sh sets another with COUNTER_BAUD.
#ifndef COUNTER_BAUD
#define COUNTER_BAUD 921600
#endif
// 8N1: ten bits on the line per byte.
#define BYTES_PER_SECOND (COUNTER_BAUD / 10)
#define LINE_BYTES 24
// 50 lines per write: 1200 bytes, about 13 ms at 921600 baud.
#define LINES_PER_CHUNK 50
#define CHUNK_BYTES (LINE_BYTES * LINES_PER_CHUNK)

static void fill_chunk(char *chunk, uint32_t *seq) {
  char line[LINE_BYTES + 1];
  for (int i = 0; i < LINES_PER_CHUNK; i++) {
    uint32_t value = *seq;
    uint32_t check = value * 2654435761u;
    snprintf(line, sizeof line, "CNT %010" PRIu32 " %08" PRIx32 "\n", value, check);
    memcpy(chunk + i * LINE_BYTES, line, LINE_BYTES);
    *seq = value + 1;
  }
}

static void uart_counter_task(void *arg) {
  (void)arg;
  static char chunk[CHUNK_BYTES];
  uint32_t seq = 0;
  for (;;) {
    fill_chunk(chunk, &seq);
    // uart_write_bytes spins, without blocking, while the ring buffer has no room (uart_tx_all in ESP-IDF 5.5), which
    // starves the idle task until the task watchdog prints into the output. So it is called only when the chunk fits;
    // meanwhile the task sleeps a tick (10 ms, about 920 bytes at 921600 baud), and the 8 KiB buffer, about 89 ms of
    // output, keeps the UART busy.
    size_t room = 0;
    while (uart_get_tx_buffer_free_size(UART_NUM_0, &room) == ESP_OK && room < CHUNK_BYTES + 64) vTaskDelay(1);
    uart_write_bytes(UART_NUM_0, chunk, CHUNK_BYTES);
  }
}

#if SOC_USB_SERIAL_JTAG_SUPPORTED
static void usj_counter_task(void *arg) {
  (void)arg;
  static char chunk[CHUNK_BYTES];
  static const char banner[] = "BOARDYARD-COUNTER v1 " CONFIG_IDF_TARGET " usb-serial-jtag\n";
  usb_serial_jtag_write_bytes(banner, sizeof banner - 1, portMAX_DELAY);
  uint32_t seq = 0;
  uint64_t sent = 0;
  int64_t start = esp_timer_get_time();
  for (;;) {
    uint64_t allowed = (uint64_t)(esp_timer_get_time() - start) * BYTES_PER_SECOND / 1000000;
    if (sent + CHUNK_BYTES > allowed) {
      vTaskDelay(1);
      continue;
    }
    fill_chunk(chunk, &seq);
    // portMAX_DELAY: while the host does not read, the line waits here instead of being dropped.
    int written = 0;
    while (written < CHUNK_BYTES) {
      written += usb_serial_jtag_write_bytes(chunk + written, CHUNK_BYTES - written, portMAX_DELAY);
    }
    sent += CHUNK_BYTES;
  }
}
#endif

void app_main(void) {
  // The banner goes out at 115200, the console's rate, so the server can switch its port when it sees it
  // (baudSwitchPattern); the pause gives it time before the first byte at the new rate.
  printf("BOARDYARD-COUNTER v1 %s baud %d\n", CONFIG_IDF_TARGET, COUNTER_BAUD);
  fflush(stdout);
  ESP_ERROR_CHECK(uart_driver_install(UART_NUM_0, 256, 8192, 0, NULL, 0));
  ESP_ERROR_CHECK(uart_wait_tx_done(UART_NUM_0, pdMS_TO_TICKS(100)));
  vTaskDelay(pdMS_TO_TICKS(300));
  ESP_ERROR_CHECK(uart_set_baudrate(UART_NUM_0, COUNTER_BAUD));
  xTaskCreate(uart_counter_task, "uart_counter", 4096, NULL, 5, NULL);

#if SOC_USB_SERIAL_JTAG_SUPPORTED
  usb_serial_jtag_driver_config_t usj = {.tx_buffer_size = 8192, .rx_buffer_size = 256};
  ESP_ERROR_CHECK(usb_serial_jtag_driver_install(&usj));
  xTaskCreate(usj_counter_task, "usj_counter", 4096, NULL, 5, NULL);
#endif
}
