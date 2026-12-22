idf_component_register(
    SRCS "main.c"
    INCLUDE_DIRS "."
    REQUIRES
        esp_wifi
        esp_http_server
        esp_websocket_client
        esp_netif
        nvs_flash
        cjson
        esp_driver_gpio
        esp_driver_rmt
        esp_timer
        heap
        mbedtls
)
