// Burst firmware of test/perf/seven-boards.md ("bursts that end on a packet boundary"): every 200 ms UART0 sends one burst of an exact
// length, cycling through 32, 64, 96, 128, 31, 33, 1 and 512 bytes, each burst filled with one letter (A..Z in turn),
// at 921600 baud. A host driver whose reads wait for a short packet holds the bursts that are a multiple of 32 bytes.
#include <string.h>
#include "driver/uart.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"

void app_main(void) {
  static const int lens[] = {32, 64, 96, 128, 31, 33, 1, 512};
  static char buf[512];
  ESP_ERROR_CHECK(uart_driver_install(UART_NUM_0, 256, 0, 0, NULL, 0));
  ESP_ERROR_CHECK(uart_wait_tx_done(UART_NUM_0, pdMS_TO_TICKS(100)));
  ESP_ERROR_CHECK(uart_set_baudrate(UART_NUM_0, 921600));
  vTaskDelay(pdMS_TO_TICKS(1000));
  TickType_t last = xTaskGetTickCount();
  for (unsigned k = 0;; k++) {
    int n = lens[k % 8];
    memset(buf, 'A' + (k % 26), n);
    uart_write_bytes(UART_NUM_0, buf, n);
    uart_wait_tx_done(UART_NUM_0, portMAX_DELAY);
    vTaskDelayUntil(&last, pdMS_TO_TICKS(200));
  }
}
