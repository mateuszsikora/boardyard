# The USB-Serial/JTAG driver compiles to nothing on the ESP32, which has no such peripheral.
idf_component_register(
  SRCS "main.c"
  PRIV_REQUIRES
    esp_driver_uart
    esp_driver_usb_serial_jtag
    esp_timer
)

# COUNTER_BAUD in the environment of the build (build.sh) replaces the default rate of 921600 baud.
if(DEFINED ENV{COUNTER_BAUD})
  target_compile_definitions(${COMPONENT_LIB} PRIVATE COUNTER_BAUD=$ENV{COUNTER_BAUD})
endif()
