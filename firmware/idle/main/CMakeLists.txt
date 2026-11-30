# Every component registers on all four chips; the USB-Serial/JTAG driver and esp_psram compile to nothing where
# the chip has no such peripheral or PSRAM is off.
idf_component_register(
  SRCS "main.c"
  PRIV_REQUIRES
    efuse
    esp_driver_gpio
    esp_driver_rmt
    esp_driver_uart
    esp_driver_usb_serial_jtag
    esp_hw_support
    esp_partition
    esp_psram
    esp_timer
    nvs_flash
    vfs
)
