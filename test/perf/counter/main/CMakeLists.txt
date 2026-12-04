# The USB-Serial/JTAG driver compiles to nothing on the ESP32, which has no such peripheral.
idf_component_register(
  SRCS "main.c"
  PRIV_REQUIRES
    esp_driver_uart
    esp_driver_usb_serial_jtag
    esp_timer
)
