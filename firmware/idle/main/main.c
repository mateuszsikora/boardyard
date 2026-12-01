// boardyard idle firmware (plan U14): the heartbeat line every second, the `ping` and `identify` commands on UART0
// and USB-Serial/JTAG, and the flash and PSRAM self-test at startup. The heartbeat and the commands are specified in
// docs/idle-heartbeat-v1.md; how the firmware works is in docs/features/cleanup-technical.md.

#include <inttypes.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "driver/gpio.h"
#include "driver/rmt_tx.h"
#include "driver/uart.h"
#include "driver/uart_vfs.h"
#include "esp_log.h"
#include "esp_mac.h"
#include "esp_partition.h"
#include "esp_private/esp_gpio_reserve.h"
#include "esp_random.h"
#include "esp_timer.h"
#include "freertos/FreeRTOS.h"
#include "freertos/semphr.h"
#include "freertos/task.h"
#include "nvs.h"
#include "nvs_flash.h"
#include "sdkconfig.h"
#include "soc/soc_caps.h"
#include "soc/uart_pins.h"

#if SOC_USB_SERIAL_JTAG_SUPPORTED
#include "driver/usb_serial_jtag.h"
#include "driver/usb_serial_jtag_vfs.h"
#include "soc/io_mux_reg.h"
#endif

#if CONFIG_SPIRAM
#include "esp_psram.h"
#endif

static const char *TAG = "boardyard-idle";

#define HEARTBEAT_PERIOD_MS 1000
#define BLINK_HALF_PERIOD_MS 100
#define IDENTIFY_DEFAULT_SECONDS 60
#define IDENTIFY_MAX_SECONDS 600
#define COMMAND_MAX_LENGTH 128
#define ERROR_MAX_LENGTH 96
#define USJ_WRITE_TIMEOUT_MS 20
#define LINE_OUT_MAX 192

#define SELFTEST_PARTITION_LABEL "selftest"
#define BOOT_COUNTER_NAMESPACE "boardyard"
#define BOOT_COUNTER_KEY "boots"

#define LED_MAX_PINS 2
#define WS2812_RESOLUTION_HZ 10000000
// One tick is 0.1 us. WS2812 bits: 0 is 0.3 us high and 0.9 us low, 1 is 0.9 us high and 0.3 us low.
#define WS2812_T_SHORT 3
#define WS2812_T_LONG 9
// 300 us low in one symbol (two halves of 150 us): the latch ("reset") of WS2812B parts, which need more than 280 us.
#define WS2812_RESET_HALF 1500
#define WS2812_BRIGHTNESS 0x40

// ---------------------------------------------------------------------------------------------------------------
// Output: every line goes to UART0 and, where the chip has it, to USB-Serial/JTAG, through their drivers.

typedef enum {
  PORT_UART0 = 0,
  PORT_USB_SERIAL_JTAG = 1,
} port_t;

static SemaphoreHandle_t s_output_lock;
#if SOC_USB_SERIAL_JTAG_SUPPORTED
static bool s_usj_ready;
#endif

static void port_write(port_t port, const char *data, size_t length) {
  if (port == PORT_UART0) {
    uart_write_bytes(UART_NUM_0, data, length);
    return;
  }
#if SOC_USB_SERIAL_JTAG_SUPPORTED
  // Bounded wait: with no host reading the port, the driver's buffer fills and a line that does not fit is dropped
  // whole (the driver takes all of it or none), instead of stalling the heartbeat on UART0.
  if (s_usj_ready) usb_serial_jtag_write_bytes(data, length, pdMS_TO_TICKS(USJ_WRITE_TIMEOUT_MS));
#endif
}

// One driver call per line, terminator included: uart_write_bytes holds the driver's TX lock for the whole call, so
// a log line from another task (which the VFS writes character by character) can come before or after a heartbeat
// but never inside it, and USB-Serial/JTAG takes the whole line or none of it.
static void write_line(port_t port, const char *line) {
  char out[LINE_OUT_MAX];
  int length = snprintf(out, sizeof(out), "%s\r\n", line);
  if (length < 0) return;
  if ((size_t)length >= sizeof(out)) {
    // Never happens with the lines this firmware writes; keep the line ending if it does.
    length = sizeof(out) - 1;
    out[length - 2] = '\r';
    out[length - 1] = '\n';
  }
  xSemaphoreTake(s_output_lock, portMAX_DELAY);
  port_write(port, out, (size_t)length);
  xSemaphoreGive(s_output_lock);
}

static void write_line_everywhere(const char *line) {
  write_line(PORT_UART0, line);
#if SOC_USB_SERIAL_JTAG_SUPPORTED
  write_line(PORT_USB_SERIAL_JTAG, line);
#endif
}

// ---------------------------------------------------------------------------------------------------------------
// Self-test: one sector of the `selftest` partition, rotated by the boot counter, and PSRAM detection.

typedef struct {
  bool flash_ok;
  int sector;  // -1 when the self-test partition is missing
  uint32_t psram_mb;
} self_test_t;

static self_test_t s_self_test;

// The boot counter lives in NVS. A missing counter (new or erased NVS) starts at a random value, so a board whose
// NVS is erased by every cleanup still spreads the test over all sectors instead of always testing sector 0.
static uint32_t next_boot_count(void) {
  esp_err_t err = nvs_flash_init();
  if (err == ESP_ERR_NVS_NO_FREE_PAGES || err == ESP_ERR_NVS_NEW_VERSION_FOUND) {
    nvs_flash_erase();
    err = nvs_flash_init();
  }
  if (err != ESP_OK) {
    ESP_LOGW(TAG, "NVS unavailable (%s), using a random boot counter", esp_err_to_name(err));
    return esp_random();
  }
  nvs_handle_t handle;
  if (nvs_open(BOOT_COUNTER_NAMESPACE, NVS_READWRITE, &handle) != ESP_OK) return esp_random();
  uint32_t count;
  if (nvs_get_u32(handle, BOOT_COUNTER_KEY, &count) != ESP_OK) count = esp_random();
  count++;
  nvs_set_u32(handle, BOOT_COUNTER_KEY, count);
  nvs_commit(handle);
  nvs_close(handle);
  return count;
}

static bool test_flash_sector(const esp_partition_t *partition, size_t offset, size_t size, uint32_t seed) {
  uint8_t *pattern = malloc(size);
  uint8_t *readback = malloc(size);
  bool ok = pattern != NULL && readback != NULL;
  if (ok) ok = esp_partition_erase_range(partition, offset, size) == ESP_OK;
  if (ok) ok = esp_partition_read_raw(partition, offset, readback, size) == ESP_OK;
  for (size_t i = 0; ok && i < size; i++) ok = readback[i] == 0xFF;
  if (ok) {
    // xorshift32 seeded by the boot counter: a different pattern on every boot, never all 0xFF.
    uint32_t x = seed | 1;
    for (size_t i = 0; i < size; i++) {
      x ^= x << 13;
      x ^= x >> 17;
      x ^= x << 5;
      pattern[i] = (uint8_t)x;
    }
    ok = esp_partition_write_raw(partition, offset, pattern, size) == ESP_OK;
  }
  if (ok) ok = esp_partition_read_raw(partition, offset, readback, size) == ESP_OK;
  if (ok) ok = memcmp(pattern, readback, size) == 0;
  free(pattern);
  free(readback);
  return ok;
}

static void run_self_test(void) {
  uint32_t boots = next_boot_count();
  const esp_partition_t *partition =
      esp_partition_find_first(ESP_PARTITION_TYPE_DATA, ESP_PARTITION_SUBTYPE_ANY, SELFTEST_PARTITION_LABEL);
  if (partition == NULL || partition->erase_size == 0 || partition->size < partition->erase_size) {
    ESP_LOGE(TAG, "self-test partition \"%s\" not found", SELFTEST_PARTITION_LABEL);
    s_self_test.flash_ok = false;
    s_self_test.sector = -1;
  } else {
    uint32_t sectors = partition->size / partition->erase_size;
    s_self_test.sector = (int)(boots % sectors);
    s_self_test.flash_ok =
        test_flash_sector(partition, (size_t)s_self_test.sector * partition->erase_size, partition->erase_size, boots);
    ESP_LOGI(TAG, "flash self-test of sector %d of %" PRIu32 ": %s", s_self_test.sector, sectors,
             s_self_test.flash_ok ? "ok" : "fail");
  }
  s_self_test.psram_mb = 0;
#if CONFIG_SPIRAM
  if (esp_psram_is_initialized()) s_self_test.psram_mb = (uint32_t)(esp_psram_get_size() / (1024 * 1024));
#endif
}

// ---------------------------------------------------------------------------------------------------------------
// Identify: a fast blink on the board's LED, driven only while identifying.

typedef enum {
  LED_GPIO,    // plain LED: the line toggles high and low
  LED_WS2812,  // WS2812 data line: lit and dark frames, the line idles low
  LED_HYBRID,  // GPIO8 on C3 and C6 DevKits: a lit frame with the line held low, a dark frame with it held high
} led_kind_t;

typedef struct {
  led_kind_t kind;
  int pin;
} led_pin_t;

typedef struct {
  int count;
  led_pin_t pins[LED_MAX_PINS];
} led_plan_t;

typedef struct {
  led_pin_t spec;
  gpio_io_config_t saved;
  rmt_channel_handle_t channel;
  rmt_encoder_handle_t encoder;
} led_driver_t;

static struct {
  SemaphoreHandle_t lock;
  bool active;
  int64_t until_us;
  bool lit;
  int count;
  led_driver_t drivers[LED_MAX_PINS];
} s_identify;

static const rmt_symbol_word_t WS2812_RESET = {
    .level0 = 0, .duration0 = WS2812_RESET_HALF, .level1 = 0, .duration1 = WS2812_RESET_HALF};
static const rmt_symbol_word_t WS2812_BIT0 = {
    .level0 = 1, .duration0 = WS2812_T_SHORT, .level1 = 0, .duration1 = WS2812_T_LONG};
static const rmt_symbol_word_t WS2812_BIT1 = {
    .level0 = 1, .duration0 = WS2812_T_LONG, .level1 = 0, .duration1 = WS2812_T_SHORT};

// The pins ESP-IDF reserved for the SPI flash and PSRAM before app_main. Taken once at startup, because the RMT
// driver reserves a pin of its own while a blink runs, and a check of the live reservations would then refuse a
// second `identify on` for the pin that is blinking.
static uint64_t s_reserved_at_boot;

static void snapshot_reserved_pins(void) {
  for (int pin = 0; pin < GPIO_NUM_MAX; pin++)
    if (esp_gpio_is_reserved(BIT64(pin))) s_reserved_at_boot |= BIT64(pin);
}

// Writes a refusal to `error` and returns false when driving `pin` could hang the firmware or cut its link.
static bool check_pin(int pin, char *error) {
  if (pin < 0 || pin >= GPIO_NUM_MAX || !GPIO_IS_VALID_OUTPUT_GPIO(pin)) {
    snprintf(error, ERROR_MAX_LENGTH, "GPIO%d is not an output pin on %s", pin, CONFIG_IDF_TARGET);
    return false;
  }
  if (s_reserved_at_boot & BIT64(pin)) {
    snprintf(error, ERROR_MAX_LENGTH, "GPIO%d is reserved for flash or PSRAM", pin);
    return false;
  }
  if (pin == U0TXD_GPIO_NUM || pin == U0RXD_GPIO_NUM) {
    snprintf(error, ERROR_MAX_LENGTH, "GPIO%d is UART0", pin);
    return false;
  }
#if SOC_USB_SERIAL_JTAG_SUPPORTED
  if (pin == USB_INT_PHY0_DM_GPIO_NUM || pin == USB_INT_PHY0_DP_GPIO_NUM) {
    snprintf(error, ERROR_MAX_LENGTH, "GPIO%d is USB", pin);
    return false;
  }
#endif
  return true;
}

// The DevKit defaults of `led=auto`.
static bool auto_led(led_plan_t *plan, char *error) {
#if CONFIG_IDF_TARGET_ESP32S3
  // DevKitC-1 v1.0 has its WS2812 on GPIO48, v1.1 on GPIO38; the firmware cannot tell them apart.
  plan->count = 2;
  plan->pins[0] = (led_pin_t){LED_WS2812, 48};
  plan->pins[1] = (led_pin_t){LED_WS2812, 38};
#elif CONFIG_IDF_TARGET_ESP32C3 || CONFIG_IDF_TARGET_ESP32C6
  // A WS2812 on DevKitM-1 and DevKitC-1, an active-low plain LED on the C3 SuperMini.
  plan->count = 1;
  plan->pins[0] = (led_pin_t){LED_HYBRID, 8};
#elif CONFIG_IDF_TARGET_ESP32
  // The blue LED of many ESP32 boards.
  plan->count = 1;
  plan->pins[0] = (led_pin_t){LED_GPIO, 2};
#else
  snprintf(error, ERROR_MAX_LENGTH, "led=auto has no default on %s", CONFIG_IDF_TARGET);
  return false;
#endif
  for (int i = 0; i < plan->count; i++)
    if (!check_pin(plan->pins[i].pin, error)) return false;
  return true;
}

// Parses a non-negative decimal number of at most `max_digits` digits; returns -1 when it is not one.
static long parse_number(const char *text, int max_digits) {
  int digits = 0;
  long value = 0;
  for (const char *p = text; *p != '\0'; p++, digits++) {
    if (*p < '0' || *p > '9' || digits >= max_digits) return -1;
    value = value * 10 + (*p - '0');
  }
  return digits == 0 ? -1 : value;
}

static bool parse_led(const char *spec, led_plan_t *plan, char *error) {
  if (strcmp(spec, "auto") == 0) return auto_led(plan, error);
  if (strcmp(spec, "none") == 0) {
    snprintf(error, ERROR_MAX_LENGTH, "led=none: this board has no LED to blink");
    return false;
  }
  led_kind_t kind;
  const char *number;
  if (strncmp(spec, "gpio:", 5) == 0) {
    kind = LED_GPIO;
    number = spec + 5;
  } else if (strncmp(spec, "ws2812:", 7) == 0) {
    kind = LED_WS2812;
    number = spec + 7;
  } else {
    snprintf(error, ERROR_MAX_LENGTH, "led must be auto, none, gpio:<n> or ws2812:<n>");
    return false;
  }
  long pin = parse_number(number, 2);
  if (pin < 0) {
    snprintf(error, ERROR_MAX_LENGTH, "led must be auto, none, gpio:<n> or ws2812:<n>");
    return false;
  }
  if (!check_pin((int)pin, error)) return false;
  plan->count = 1;
  plan->pins[0] = (led_pin_t){kind, (int)pin};
  return true;
}

static void ws2812_show(led_driver_t *driver, bool lit, int end_level) {
  rmt_symbol_word_t frame[26];
  uint32_t grb = lit ? (WS2812_BRIGHTNESS << 16) | (WS2812_BRIGHTNESS << 8) | WS2812_BRIGHTNESS : 0;
  frame[0] = WS2812_RESET;  // also pulls a line held high back low for a full latch before the data
  for (int i = 0; i < 24; i++) frame[1 + i] = (grb >> (23 - i)) & 1 ? WS2812_BIT1 : WS2812_BIT0;
  frame[25] = WS2812_RESET;  // the latch, before the line goes to `end_level`
  // Never block on a full queue: a transmission that does not finish must not stall commands and the heartbeat,
  // which wait for the same lock. A frame that does not fit is dropped; the next one comes 100 ms later.
  rmt_transmit_config_t config = {.loop_count = 0, .flags.eot_level = end_level, .flags.queue_nonblocking = 1};
  if (rmt_transmit(driver->channel, driver->encoder, frame, sizeof(frame), &config) == ESP_OK)
    rmt_tx_wait_all_done(driver->channel, pdMS_TO_TICKS(20));
}

static void led_show(led_driver_t *driver, bool lit) {
  switch (driver->spec.kind) {
    case LED_GPIO:
      gpio_set_level(driver->spec.pin, lit);
      break;
    case LED_WS2812:
      ws2812_show(driver, lit, 0);
      break;
    case LED_HYBRID:
      // Lit: WS2812 lit, line low (an active-low LED is on). Dark: WS2812 dark, line high (that LED is off).
      ws2812_show(driver, lit, lit ? 0 : 1);
      break;
  }
}

// Gives the pin back as identify found it: GPIO function, output off, pulls and input as they were.
static void pin_restore(int pin, const gpio_io_config_t *saved) {
  gpio_reset_pin(pin);
  if (!saved->pu) gpio_pullup_dis(pin);
  if (saved->pd) gpio_pulldown_en(pin);
  if (saved->ie) gpio_input_enable(pin);
}

static void led_close(led_driver_t *driver) {
  if (driver->channel != NULL) {
    ws2812_show(driver, false, driver->spec.kind == LED_HYBRID ? 1 : 0);
    rmt_disable(driver->channel);
    rmt_del_channel(driver->channel);
    driver->channel = NULL;
  }
  if (driver->encoder != NULL) {
    rmt_del_encoder(driver->encoder);
    driver->encoder = NULL;
  }
  pin_restore(driver->spec.pin, &driver->saved);
}

static bool led_open(led_driver_t *driver, led_pin_t spec, char *error) {
  memset(driver, 0, sizeof(*driver));
  driver->spec = spec;
  gpio_get_io_config(spec.pin, &driver->saved);
  esp_err_t err;
  if (spec.kind == LED_GPIO) {
    gpio_config_t config = {.pin_bit_mask = BIT64(spec.pin), .mode = GPIO_MODE_OUTPUT};
    err = gpio_config(&config);
  } else {
    rmt_tx_channel_config_t config = {
        .gpio_num = spec.pin,
        .clk_src = RMT_CLK_SRC_DEFAULT,
        .resolution_hz = WS2812_RESOLUTION_HZ,
        .mem_block_symbols = SOC_RMT_MEM_WORDS_PER_CHANNEL,
        .trans_queue_depth = 2,
    };
    err = rmt_new_tx_channel(&config, &driver->channel);
    if (err == ESP_OK) {
      rmt_copy_encoder_config_t encoder_config = {};
      err = rmt_new_copy_encoder(&encoder_config, &driver->encoder);
    }
    if (err == ESP_OK) err = rmt_enable(driver->channel);
  }
  if (err != ESP_OK) {
    snprintf(error, ERROR_MAX_LENGTH, "cannot drive GPIO%d: %s", spec.pin, esp_err_to_name(err));
    led_close(driver);
    return false;
  }
  return true;
}

// Callers hold s_identify.lock.
static void identify_stop_locked(void) {
  for (int i = 0; i < s_identify.count; i++) led_close(&s_identify.drivers[i]);
  s_identify.count = 0;
  s_identify.active = false;
}

static bool identify_start(const led_plan_t *plan, int seconds, char *error) {
  xSemaphoreTake(s_identify.lock, portMAX_DELAY);
  identify_stop_locked();
  bool ok = true;
  for (int i = 0; ok && i < plan->count; i++) {
    ok = led_open(&s_identify.drivers[i], plan->pins[i], error);
    if (ok) s_identify.count = i + 1;
  }
  if (ok) {
    s_identify.active = true;
    s_identify.until_us = esp_timer_get_time() + (int64_t)seconds * 1000000;
    s_identify.lit = false;
  } else {
    identify_stop_locked();
  }
  xSemaphoreGive(s_identify.lock);
  return ok;
}

static void identify_stop(void) {
  xSemaphoreTake(s_identify.lock, portMAX_DELAY);
  identify_stop_locked();
  xSemaphoreGive(s_identify.lock);
}

static bool identify_is_on(void) {
  xSemaphoreTake(s_identify.lock, portMAX_DELAY);
  bool on = s_identify.active && esp_timer_get_time() < s_identify.until_us;
  xSemaphoreGive(s_identify.lock);
  return on;
}

static void blink_task(void *arg) {
  (void)arg;
  for (;;) {
    xSemaphoreTake(s_identify.lock, portMAX_DELAY);
    if (s_identify.active) {
      if (esp_timer_get_time() >= s_identify.until_us) {
        identify_stop_locked();
      } else {
        s_identify.lit = !s_identify.lit;
        for (int i = 0; i < s_identify.count; i++) led_show(&s_identify.drivers[i], s_identify.lit);
      }
    }
    xSemaphoreGive(s_identify.lock);
    vTaskDelay(pdMS_TO_TICKS(BLINK_HALF_PERIOD_MS));
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Commands, one per line, answered on the port they came from.

#define IDENTIFY_USAGE "usage: identify on [seconds] [led=auto|none|gpio:<n>|ws2812:<n>] | identify off"

static void reply_error(port_t port, const char *message) {
  char line[ERROR_MAX_LENGTH + 8];
  snprintf(line, sizeof(line), "ERR %s", message);
  write_line(port, line);
}

static void handle_identify_on(port_t port, char **save) {
  long seconds = -1;
  const char *led = NULL;
  for (char *token = strtok_r(NULL, " \t", save); token != NULL; token = strtok_r(NULL, " \t", save)) {
    if (strncmp(token, "led=", 4) == 0 && led == NULL) {
      led = token + 4;
    } else if (token[0] >= '0' && token[0] <= '9' && seconds < 0) {
      seconds = parse_number(token, 4);
      if (seconds < 1 || seconds > IDENTIFY_MAX_SECONDS) {
        reply_error(port, "seconds must be 1 to 600");
        return;
      }
    } else {
      reply_error(port, IDENTIFY_USAGE);
      return;
    }
  }
  char error[ERROR_MAX_LENGTH];
  led_plan_t plan;
  if (!parse_led(led == NULL ? "auto" : led, &plan, error) ||
      !identify_start(&plan, seconds < 0 ? IDENTIFY_DEFAULT_SECONDS : (int)seconds, error)) {
    reply_error(port, error);
    return;
  }
  write_line(port, "OK");
}

static void handle_command(port_t port, char *line) {
  char *save = NULL;
  char *command = strtok_r(line, " \t", &save);
  if (command == NULL) return;
  if (strcmp(command, "ping") == 0) {
    if (strtok_r(NULL, " \t", &save) != NULL) {
      reply_error(port, "usage: ping");
      return;
    }
    write_line(port, "OK");
  } else if (strcmp(command, "identify") == 0) {
    char *action = strtok_r(NULL, " \t", &save);
    if (action != NULL && strcmp(action, "on") == 0) {
      handle_identify_on(port, &save);
    } else if (action != NULL && strcmp(action, "off") == 0 && strtok_r(NULL, " \t", &save) == NULL) {
      identify_stop();
      write_line(port, "OK");
    } else {
      reply_error(port, IDENTIFY_USAGE);
    }
  } else {
    reply_error(port, "unknown command");
  }
}

static int port_read(port_t port, uint8_t *buffer, size_t size) {
  if (port == PORT_UART0) return uart_read_bytes(UART_NUM_0, buffer, size, pdMS_TO_TICKS(20));
#if SOC_USB_SERIAL_JTAG_SUPPORTED
  return usb_serial_jtag_read_bytes(buffer, size, portMAX_DELAY);
#else
  return 0;
#endif
}

static void command_task(void *arg) {
  port_t port = (port_t)(intptr_t)arg;
  char line[COMMAND_MAX_LENGTH + 1];
  size_t length = 0;
  bool overflow = false;
  uint8_t buffer[64];
  for (;;) {
    int count = port_read(port, buffer, sizeof(buffer));
    for (int i = 0; i < count; i++) {
      char c = (char)buffer[i];
      if (c == '\t') c = ' ';  // a separator, like a space
      if (c == '\r' || c == '\n') {
        if (overflow) {
          reply_error(port, "line too long");
        } else if (length > 0) {
          line[length] = '\0';
          handle_command(port, line);
        }
        length = 0;
        overflow = false;
      } else if (overflow || c < 0x20 || c > 0x7e) {
        continue;
      } else if (length < COMMAND_MAX_LENGTH) {
        line[length++] = c;
      } else {
        overflow = true;
      }
    }
  }
}

// ---------------------------------------------------------------------------------------------------------------

static void install_drivers(void) {
  // UART0 keeps the console's pins and baud rate; the driver only adds buffered reads and writes. stdout (and
  // ESP_LOG) moves onto the drivers too, so a log line never races a heartbeat in the hardware FIFO.
  ESP_ERROR_CHECK(uart_driver_install(UART_NUM_0, 256, 1024, 0, NULL, 0));
  uart_vfs_dev_use_driver(UART_NUM_0);
#if SOC_USB_SERIAL_JTAG_SUPPORTED
  // The secondary console on USB-Serial/JTAG is output only, so commands are read through the driver.
  usb_serial_jtag_driver_config_t config = USB_SERIAL_JTAG_DRIVER_CONFIG_DEFAULT();
  config.tx_buffer_size = 1024;
  if (usb_serial_jtag_driver_install(&config) == ESP_OK) {
    usb_serial_jtag_vfs_use_driver();
    s_usj_ready = true;
  } else {
    ESP_LOGE(TAG, "USB-Serial/JTAG driver not installed; commands work on UART0 only");
  }
#endif
}

void app_main(void) {
  s_output_lock = xSemaphoreCreateMutex();
  s_identify.lock = xSemaphoreCreateMutex();
  snapshot_reserved_pins();

  run_self_test();
  install_drivers();
  // From here on the heartbeat is the only regular output; driver logs (GPIO, RMT) would split its lines.
  esp_log_level_set("*", ESP_LOG_WARN);
  // The blink handles RMT failures itself (a dropped frame); a log line per frame would flood the console.
  esp_log_level_set("rmt", ESP_LOG_NONE);

  xTaskCreate(blink_task, "blink", 3072, NULL, 5, NULL);
  xTaskCreate(command_task, "cmd-uart0", 4096, (void *)(intptr_t)PORT_UART0, 6, NULL);
#if SOC_USB_SERIAL_JTAG_SUPPORTED
  if (s_usj_ready) xTaskCreate(command_task, "cmd-usj", 4096, (void *)(intptr_t)PORT_USB_SERIAL_JTAG, 6, NULL);
#endif

  uint8_t mac[6] = {0};
  ESP_ERROR_CHECK(esp_read_mac(mac, ESP_MAC_EFUSE_FACTORY));
  char sector[12];
  if (s_self_test.sector < 0)
    snprintf(sector, sizeof(sector), "none");
  else
    snprintf(sector, sizeof(sector), "%d", s_self_test.sector);
  char psram[16];
  if (s_self_test.psram_mb == 0)
    snprintf(psram, sizeof(psram), "none");
  else
    snprintf(psram, sizeof(psram), "%" PRIu32 "MB", s_self_test.psram_mb);

  char line[160];
  TickType_t wake = xTaskGetTickCount();
  for (;;) {
    snprintf(line, sizeof(line),
             "BOARDYARD-IDLE v1 chip=%s mac=%02x:%02x:%02x:%02x:%02x:%02x uptime=%" PRId64
             " flash=%s sector=%s psram=%s identify=%s",
             CONFIG_IDF_TARGET, mac[0], mac[1], mac[2], mac[3], mac[4], mac[5], esp_timer_get_time() / 1000000,
             s_self_test.flash_ok ? "ok" : "fail", sector, psram, identify_is_on() ? "on" : "off");
    write_line_everywhere(line);
    vTaskDelayUntil(&wake, pdMS_TO_TICKS(HEARTBEAT_PERIOD_MS));
  }
}
