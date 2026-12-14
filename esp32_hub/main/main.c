#include <arpa/inet.h>
#include <ctype.h>
#include <inttypes.h>
#include <netinet/in.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <time.h>

#include "cJSON.h"
#include "driver/gpio.h"
#include "driver/rmt_encoder.h"
#include "driver/rmt_tx.h"
#include "driver/rmt_types.h"
#include "esp_check.h"
#include "esp_crt_bundle.h"
#include "esp_event.h"
#include "esp_heap_caps.h"
#include "esp_http_client.h"
#include "esp_http_server.h"
#include "esp_log.h"
#include "esp_mac.h"
#include "esp_netif.h"
#include "esp_timer.h"
#include "esp_wifi.h"
#include "freertos/FreeRTOS.h"
#include "freertos/event_groups.h"
#include "freertos/semphr.h"
#include "freertos/task.h"
#include "mdns.h"
#include "nvs_flash.h"

static const char *TAG = "hub";

/* ------------------------------------------------------------------ config */

typedef struct {
    char ssid[33];
    char password[65];
    char cloud_base[128];
    char device_token[96];
} hub_config_t;

static hub_config_t g_cfg;

static void load_config(void)
{
    memset(&g_cfg, 0, sizeof(g_cfg));
    strlcpy(g_cfg.cloud_base, CONFIG_HUB_CLOUD_BASE_URL, sizeof(g_cfg.cloud_base));

    nvs_handle_t nvs;
    if (nvs_open("hub", NVS_READONLY, &nvs) == ESP_OK) {
        size_t len;
        len = sizeof(g_cfg.ssid);
        nvs_get_str(nvs, "ssid", g_cfg.ssid, &len);
        len = sizeof(g_cfg.password);
        nvs_get_str(nvs, "pass", g_cfg.password, &len);
        len = sizeof(g_cfg.cloud_base);
        nvs_get_str(nvs, "cloud", g_cfg.cloud_base, &len);
        len = sizeof(g_cfg.device_token);
        nvs_get_str(nvs, "token", g_cfg.device_token, &len);
        nvs_close(nvs);
    }
}

static bool config_complete(void)
{
    return g_cfg.ssid[0] != '\0' && g_cfg.device_token[0] != '\0';
}

/* ------------------------------------------------------------------- state */

#define PC_QUEUE_MAX 16

typedef struct {
    char comando[32];
    int64_t ts;
} queued_cmd_t;

static SemaphoreHandle_t s_lock;       /* pc_json, ack, queue */
static SemaphoreHandle_t s_pc_cmd_sem; /* signalled when queue non-empty */
static SemaphoreHandle_t s_ir_lock;

static char *s_pc_json = NULL;
static int64_t s_pc_received_ms = 0;

static queued_cmd_t s_queue[PC_QUEUE_MAX];
static int s_queue_head = 0; /* pop index */
static int s_queue_count = 0;

static char s_ack_comando[32] = "";
static char s_ack_resultado[128] = "";
static int64_t s_ack_ms = 0;
static uint32_t s_ack_seq = 0;
static uint32_t s_cloud_ack_seq = 0;

/* Cloud poll diagnostics, surfaced in build_esp_json (no serial needed). */
static int s_poll_status = 0;
static int s_poll_len = 0;
static char s_poll_cmd[32] = "";
static char s_poll_snippet[72] = "";

static volatile bool s_wifi_connected = false;
static EventGroupHandle_t s_wifi_events;
#define WIFI_CONNECTED_BIT BIT0

static int64_t now_ms(void)
{
    return esp_timer_get_time() / 1000;
}

static void set_ack(const char *comando, const char *resultado)
{
    xSemaphoreTake(s_lock, portMAX_DELAY);
    strlcpy(s_ack_comando, comando, sizeof(s_ack_comando));
    strlcpy(s_ack_resultado, resultado, sizeof(s_ack_resultado));
    s_ack_ms = now_ms();
    s_ack_seq++;
    xSemaphoreGive(s_lock);
}

static bool queue_push(const char *comando, int64_t ts)
{
    bool ok = false;
    xSemaphoreTake(s_lock, portMAX_DELAY);
    if (s_queue_count < PC_QUEUE_MAX) {
        int idx = (s_queue_head + s_queue_count) % PC_QUEUE_MAX;
        strlcpy(s_queue[idx].comando, comando, sizeof(s_queue[idx].comando));
        s_queue[idx].ts = ts;
        s_queue_count++;
        ok = true;
    }
    xSemaphoreGive(s_lock);
    if (ok) xSemaphoreGive(s_pc_cmd_sem);
    return ok;
}

static bool queue_pop(queued_cmd_t *out)
{
    bool ok = false;
    xSemaphoreTake(s_lock, portMAX_DELAY);
    if (s_queue_count > 0) {
        *out = s_queue[s_queue_head];
        s_queue_head = (s_queue_head + 1) % PC_QUEUE_MAX;
        s_queue_count--;
        ok = true;
    }
    xSemaphoreGive(s_lock);
    return ok;
}

static const char *const PC_COMMANDS[] = {
    "shutdown", "cancelar", "t3-open", "t3-close", "sleep-on", "sleep-off",
};

static bool is_pc_command(const char *cmd)
{
    for (size_t i = 0; i < sizeof(PC_COMMANDS) / sizeof(PC_COMMANDS[0]); i++) {
        if (strcmp(cmd, PC_COMMANDS[i]) == 0) return true;
    }
    return false;
}

static bool is_tv_command(const char *cmd)
{
    return strncmp(cmd, "tv-", 3) == 0;
}

static bool is_known_command(const char *cmd)
{
    return is_pc_command(cmd) || is_tv_command(cmd) || strcmp(cmd, "wake") == 0;
}

/* --------------------------------------------------------------- Wake-on-LAN */

static bool parse_mac(const char *s, uint8_t mac[6])
{
    unsigned int v[6];
    if (sscanf(s, "%x:%x:%x:%x:%x:%x", &v[0], &v[1], &v[2], &v[3], &v[4], &v[5]) != 6) {
        return false;
    }
    for (int i = 0; i < 6; i++) mac[i] = (uint8_t)v[i];
    return true;
}

static esp_err_t wol_send(void)
{
    uint8_t mac[6];
    if (!parse_mac(CONFIG_HUB_PC_MAC, mac)) return ESP_ERR_INVALID_ARG;

    uint8_t packet[102];
    memset(packet, 0xFF, 6);
    for (int i = 0; i < 16; i++) memcpy(packet + 6 + i * 6, mac, 6);

    int sock = socket(AF_INET, SOCK_DGRAM, IPPROTO_UDP);
    if (sock < 0) return ESP_FAIL;
    int broadcast = 1;
    setsockopt(sock, SOL_SOCKET, SO_BROADCAST, &broadcast, sizeof(broadcast));

    struct sockaddr_in dest = {
        .sin_family = AF_INET,
        .sin_port = htons(9),
        .sin_addr.s_addr = htonl(INADDR_BROADCAST),
    };
    int sent = sendto(sock, packet, sizeof(packet), 0,
                      (struct sockaddr *)&dest, sizeof(dest));
    close(sock);
    return sent == (int)sizeof(packet) ? ESP_OK : ESP_FAIL;
}

/* ------------------------------------------------------------------------ IR */

// Samsung protocol (IRremoteESP8266 ir_Samsung.cpp): header 4480/4480us,
// bit mark 560us, one-space 1680us, zero-space 560us, footer mark 560us,
// data transmitted MSB first, 38kHz carrier at 33% duty.
#define IR_HDR_MARK_US 4480
#define IR_HDR_SPACE_US 4480
#define IR_BIT_MARK_US 560
#define IR_ONE_SPACE_US 1680
#define IR_ZERO_SPACE_US 560

typedef struct {
    const char *name;
    uint32_t code;
} ir_entry_t;

static const ir_entry_t IR_TABLE[] = {
    {"tv-power",    0xE0E040BF},
    {"tv-vol-up",   0xE0E0E01F},
    {"tv-vol-down", 0xE0E0D02F},
    {"tv-mute",     0xE0E0F00F},
    {"tv-source",   0xE0E0807F},
    {"tv-ch-up",    0xE0E048B7},
    {"tv-ch-down",  0xE0E008F7},
};

static rmt_channel_handle_t s_ir_chan = NULL;
static rmt_encoder_handle_t s_ir_encoder = NULL;

static esp_err_t ir_init(void)
{
    rmt_tx_channel_config_t cfg = {
        .gpio_num = (gpio_num_t)CONFIG_HUB_IR_GPIO,
        .clk_src = RMT_CLK_SRC_DEFAULT,
        .resolution_hz = 1000000,
        .mem_block_symbols = 128,
        .trans_queue_depth = 4,
        .flags.invert_out = 0,
        .flags.init_level = 0,
    };
    esp_err_t err = rmt_new_tx_channel(&cfg, &s_ir_chan);
    if (err != ESP_OK) return err;

    rmt_carrier_config_t carrier = {
        .frequency_hz = 38000,
        .duty_cycle = 0.33f, /* fraction, not percent (IDF test apps use 0.33) */
        .flags.polarity_active_low = 0,
        .flags.always_on = 0,
    };
    err = rmt_apply_carrier(s_ir_chan, &carrier);
    if (err != ESP_OK) return err;

    rmt_copy_encoder_config_t enc_cfg = {};
    err = rmt_new_copy_encoder(&enc_cfg, &s_ir_encoder);
    if (err != ESP_OK) return err;

    return rmt_enable(s_ir_chan);
}

static void ir_push(rmt_symbol_word_t *syms, int *idx, uint32_t dur_us, uint32_t level)
{
    syms[*idx].level0 = (uint16_t)level;
    syms[*idx].duration0 = (uint16_t)dur_us;
    syms[*idx].level1 = 0;
    syms[*idx].duration1 = 0;
    (*idx)++;
}

static esp_err_t ir_send_samsung(uint32_t code)
{
    if (!s_ir_chan) return ESP_ERR_INVALID_STATE;
    xSemaphoreTake(s_ir_lock, portMAX_DELAY);

    rmt_symbol_word_t syms[80];
    int n = 0;
    ir_push(syms, &n, IR_HDR_MARK_US, 1);
    ir_push(syms, &n, IR_HDR_SPACE_US, 0);
    for (int bit = 31; bit >= 0; bit--) {
        ir_push(syms, &n, IR_BIT_MARK_US, 1);
        ir_push(syms, &n, (code >> bit) & 1u ? IR_ONE_SPACE_US : IR_ZERO_SPACE_US, 0);
    }
    ir_push(syms, &n, IR_BIT_MARK_US, 1); /* footer mark */

    rmt_transmit_config_t tx_cfg = { .loop_count = 0 };
    esp_err_t err = rmt_transmit(s_ir_chan, s_ir_encoder, syms,
                                 sizeof(rmt_symbol_word_t) * n, &tx_cfg);
    if (err == ESP_OK) {
        err = rmt_tx_wait_all_done(s_ir_chan, pdMS_TO_TICKS(500));
    }
    xSemaphoreGive(s_ir_lock);
    return err;
}

static esp_err_t ir_send_command(const char *cmd)
{
    for (size_t i = 0; i < sizeof(IR_TABLE) / sizeof(IR_TABLE[0]); i++) {
        if (strcmp(cmd, IR_TABLE[i].name) == 0) {
            return ir_send_samsung(IR_TABLE[i].code);
        }
    }
    return ESP_ERR_NOT_FOUND;
}

/* ------------------------------------------------------------ command routing */

// Returns a static-ish result string in `result` (caller-provided buffer).
static void route_command(const char *cmd, int64_t ts, char *result, size_t result_len)
{
    if (strcmp(cmd, "wake") == 0) {
        esp_err_t err = wol_send();
        snprintf(result, result_len, "%s",
                 err == ESP_OK ? "magic packet sent" : "wol failed");
        set_ack(cmd, result);
        return;
    }
    if (is_tv_command(cmd)) {
        esp_err_t err = ir_send_command(cmd);
        snprintf(result, result_len, "%s",
                 err == ESP_OK ? "ir sent" : "ir failed");
        set_ack(cmd, result);
        return;
    }
    if (is_pc_command(cmd)) {
        bool ok = queue_push(cmd, ts);
        snprintf(result, result_len, "%s", ok ? "queued" : "queue full");
        return;
    }
    snprintf(result, result_len, "unknown");
}

/* ------------------------------------------------------------------- helpers */

static int64_t system_now_ms(void)
{
    return now_ms();
}

static esp_err_t send_json(httpd_req_t *req, int status, const char *body)
{
    httpd_resp_set_type(req, "application/json");
    httpd_resp_set_status(req, status == 200 ? "200 OK" : "400 Bad Request");
    return httpd_resp_send(req, body, strlen(body));
}

// Read a full request body into a NUL-terminated heap buffer.
static char *read_body(httpd_req_t *req, size_t *out_len)
{
    size_t total = req->content_len;
    char *buf = malloc(total + 1);
    if (!buf) return NULL;
    size_t received = 0;
    while (received < total) {
        int ret = httpd_req_recv(req, buf + received, total - received);
        if (ret <= 0) {
            free(buf);
            return NULL;
        }
        received += ret;
    }
    buf[total] = '\0';
    if (out_len) *out_len = total;
    return buf;
}

static cJSON *build_esp_json(void)
{
    cJSON *esp = cJSON_CreateObject();
    wifi_ap_record_t ap = {0};
    char ip[16] = "0.0.0.0";
    esp_netif_t *netif = esp_netif_get_handle_from_ifkey("WIFI_STA_DEF");
    if (netif) {
        esp_netif_ip_info_t info;
        if (esp_netif_get_ip_info(netif, &info) == ESP_OK) {
            esp_ip4addr_ntoa(&info.ip, ip, sizeof(ip));
        }
    }
    cJSON_AddStringToObject(esp, "ip", ip);
    cJSON_AddNumberToObject(esp, "uptime_s", (double)(esp_timer_get_time() / 1000000));
    if (esp_wifi_sta_get_ap_info(&ap) == ESP_OK) {
        cJSON_AddNumberToObject(esp, "rssi", ap.rssi);
        cJSON_AddStringToObject(esp, "ssid", (const char *)ap.ssid);
    }
    cJSON_AddNumberToObject(esp, "heap_free", (double)heap_caps_get_free_size(MALLOC_CAP_INTERNAL));
    cJSON_AddNumberToObject(esp, "psram_free", (double)heap_caps_get_free_size(MALLOC_CAP_SPIRAM));
    cJSON_AddStringToObject(esp, "fw", "hub-1.0");
    cJSON_AddNumberToObject(esp, "poll_status", s_poll_status);
    cJSON_AddNumberToObject(esp, "poll_len", s_poll_len);
    cJSON_AddStringToObject(esp, "poll_cmd", s_poll_cmd);
    cJSON_AddStringToObject(esp, "poll_snippet", s_poll_snippet);
    uint8_t mac[6];
    char mac_str[18] = "";
    if (esp_wifi_get_mac(WIFI_IF_STA, mac) == ESP_OK) {
        snprintf(mac_str, sizeof(mac_str), "%02x:%02x:%02x:%02x:%02x:%02x",
                 mac[0], mac[1], mac[2], mac[3], mac[4], mac[5]);
    }
    cJSON_AddStringToObject(esp, "mac", mac_str);
    return esp;
}

static cJSON *build_ack_json(void)
{
    cJSON *ack = cJSON_CreateObject();
    xSemaphoreTake(s_lock, portMAX_DELAY);
    cJSON_AddStringToObject(ack, "comando", s_ack_comando);
    cJSON_AddStringToObject(ack, "resultado", s_ack_resultado);
    cJSON_AddNumberToObject(ack, "ts", (double)s_ack_ms);
    xSemaphoreGive(s_lock);
    return ack;
}

/* -------------------------------------------------------------- local server */

static esp_err_t status_post_handler(httpd_req_t *req)
{
    size_t len = 0;
    char *body = read_body(req, &len);
    if (!body) return send_json(req, 400, "{\"error\":\"no body\"}");

    xSemaphoreTake(s_lock, portMAX_DELAY);
    free(s_pc_json);
    s_pc_json = body;
    s_pc_received_ms = system_now_ms();
    xSemaphoreGive(s_lock);
    return send_json(req, 200, "{\"ok\":true}");
}

static esp_err_t status_get_handler(httpd_req_t *req)
{
    xSemaphoreTake(s_lock, portMAX_DELAY);
    char *copy = s_pc_json ? strdup(s_pc_json) : NULL;
    int64_t received = s_pc_received_ms;
    xSemaphoreGive(s_lock);

    cJSON *root = copy ? cJSON_Parse(copy) : NULL;
    free(copy);
    if (!root) root = cJSON_CreateObject();

    bool fresh = received > 0 && (system_now_ms() - received) < 15000;
    cJSON_AddNumberToObject(root, "recibido_ts", (double)(received / 1000));
    cJSON_AddBoolToObject(root, "recibido_en_celular", fresh);
    cJSON_AddItemToObject(root, "esp", build_esp_json());
    cJSON_AddItemToObject(root, "ack", build_ack_json());

    char *out = cJSON_PrintUnformatted(root);
    esp_err_t err = send_json(req, 200, out ? out : "{}");
    free(out);
    cJSON_Delete(root);
    return err;
}

static esp_err_t cmd_post_handler(httpd_req_t *req)
{
    size_t len = 0;
    char *body = read_body(req, &len);
    if (!body) return send_json(req, 400, "{\"error\":\"no body\"}");

    cJSON *j = cJSON_Parse(body);
    free(body);
    if (!j) return send_json(req, 400, "{\"error\":\"bad json\"}");

    const char *cmd_str = cJSON_GetStringValue(cJSON_GetObjectItem(j, "comando"));
    char cmd[32] = "";
    if (cmd_str) strlcpy(cmd, cmd_str, sizeof(cmd));
    double ts_d = 0;
    cJSON *ts = cJSON_GetObjectItem(j, "ts");
    if (cJSON_IsNumber(ts)) ts_d = ts->valuedouble;
    cJSON_Delete(j);

    bool spoken = strstr(req->uri, "spoken=1") != NULL;
    if (cmd[0] == '\0' || !is_known_command(cmd)) {
        if (spoken) {
            httpd_resp_set_type(req, "text/plain; charset=utf-8");
            httpd_resp_set_status(req, "400 Bad Request");
            return httpd_resp_send(req, "Unknown command.", HTTPD_RESP_USE_STRLEN);
        }
        return send_json(req, 400, "{\"error\":\"unknown command\"}");
    }
    char result[64];
    int64_t cmd_ts = ts_d > 0 ? (int64_t)ts_d : system_now_ms();
    route_command(cmd, cmd_ts, result, sizeof(result));
    if (spoken) {
        const char *sentence = "Command queued.";
        if (strcmp(cmd, "wake") == 0) sentence = "Wake command sent.";
        else if (strcmp(cmd, "shutdown") == 0) sentence = "Shutdown command queued.";
        else if (strcmp(cmd, "cancelar") == 0) sentence = "Shutdown canceled.";
        else if (strcmp(cmd, "t3-open") == 0) sentence = "Opening T3 Code.";
        else if (strcmp(cmd, "t3-close") == 0) sentence = "Closing T3 Code.";
        else if (strcmp(cmd, "sleep-on") == 0) sentence = "Black mode on.";
        else if (strcmp(cmd, "sleep-off") == 0) sentence = "Black mode off.";
        httpd_resp_set_type(req, "text/plain; charset=utf-8");
        return httpd_resp_send(req, sentence, HTTPD_RESP_USE_STRLEN);
    }
    char resp[128];
    snprintf(resp, sizeof(resp), "{\"ok\":true,\"resultado\":\"%s\"}", result);
    return send_json(req, 200, resp);
}

static esp_err_t cmd_get_handler(httpd_req_t *req)
{
    char wait_buf[16] = "0";
    int wait_s = 0;
    const char *qmark = strchr(req->uri, '?');
    if (qmark && httpd_query_key_value(qmark + 1, "wait", wait_buf, sizeof(wait_buf)) == ESP_OK) {
        wait_s = atoi(wait_buf);
    }
    if (wait_s < 0) wait_s = 0;
    if (wait_s > 30) wait_s = 30;

    queued_cmd_t item;
    memset(&item, 0, sizeof(item));
    if (!queue_pop(&item) && wait_s > 0) {
        if (xSemaphoreTake(s_pc_cmd_sem, pdMS_TO_TICKS(wait_s * 1000)) == pdTRUE) {
            queue_pop(&item);
        }
    }
    if (item.comando[0] == '\0') {
        return send_json(req, 200, "{}");
    }
    char resp[128];
    snprintf(resp, sizeof(resp), "{\"comando\":\"%s\",\"ts\":%" PRId64 "}",
             item.comando, item.ts);
    memset(&item, 0, sizeof(item));
    return send_json(req, 200, resp);
}

static esp_err_t cmd_ack_handler(httpd_req_t *req)
{
    size_t len = 0;
    char *body = read_body(req, &len);
    if (!body) return send_json(req, 400, "{\"error\":\"no body\"}");
    cJSON *j = cJSON_Parse(body);
    free(body);
    if (!j) return send_json(req, 400, "{\"error\":\"bad json\"}");
    const char *cmd = cJSON_GetStringValue(cJSON_GetObjectItem(j, "comando"));
    const char *res = cJSON_GetStringValue(cJSON_GetObjectItem(j, "resultado"));
    if (cmd) set_ack(cmd, res ? res : "");
    cJSON_Delete(j);
    return send_json(req, 200, "{\"ok\":true}");
}

// Siri: one plain-text sentence from the cached PC status. The wording
// intentionally contains "Sleep mode is on./off." so the existing
// "Modo dormir" shortcut If-condition keeps working.
static esp_err_t siri_get_handler(httpd_req_t *req)
{
    xSemaphoreTake(s_lock, portMAX_DELAY);
    char *copy = s_pc_json ? strdup(s_pc_json) : NULL;
    int64_t received = s_pc_received_ms;
    xSemaphoreGive(s_lock);

    httpd_resp_set_type(req, "text/plain; charset=utf-8");
    bool fresh = received > 0 && (system_now_ms() - received) < 15000;
    cJSON *pc = copy ? cJSON_Parse(copy) : NULL;
    free(copy);
    if (!fresh || !pc) {
        if (pc) cJSON_Delete(pc);
        return httpd_resp_send(req, "PC is off.", HTTPD_RESP_USE_STRLEN);
    }

    int ram = -1, cpu = -1;
    cJSON *ram_obj = cJSON_GetObjectItem(pc, "ram");
    if (ram_obj) {
        cJSON *pct = cJSON_GetObjectItem(ram_obj, "percent");
        if (cJSON_IsNumber(pct)) ram = (int)(pct->valuedouble + 0.5);
    }
    cJSON *cpu_obj = cJSON_GetObjectItem(pc, "cpu_percent");
    if (cJSON_IsNumber(cpu_obj)) cpu = (int)(cpu_obj->valuedouble + 0.5);
    bool t3 = cJSON_IsTrue(cJSON_GetObjectItem(pc, "t3_open"));
    bool slp = cJSON_IsTrue(cJSON_GetObjectItem(pc, "sleep_active"));
    cJSON_Delete(pc);

    char sentence[192];
    snprintf(sentence, sizeof(sentence),
             "PC is on. RAM %d percent. CPU %d percent. %s %s",
             ram, cpu,
             t3 ? "T3 Code is open." : "T3 Code is closed.",
             slp ? "Black mode is on." : "Black mode is off.");
    return httpd_resp_send(req, sentence, HTTPD_RESP_USE_STRLEN);
}

static esp_err_t root_handler(httpd_req_t *req)
{
    cJSON *root = cJSON_CreateObject();
    cJSON_AddStringToObject(root, "service", "remotecontrol-hub");
    cJSON_AddStringToObject(root, "fw", "hub-1.0");
    cJSON_AddItemToObject(root, "esp", build_esp_json());
    char *out = cJSON_PrintUnformatted(root);
    esp_err_t err = send_json(req, 200, out ? out : "{}");
    free(out);
    cJSON_Delete(root);
    return err;
}

static httpd_handle_t start_http_server(void)
{
    httpd_handle_t server = NULL;
    httpd_config_t config = HTTPD_DEFAULT_CONFIG();
    config.max_uri_handlers = 16;
    config.max_open_sockets = 7;
    config.lru_purge_enable = true;
    if (httpd_start(&server, &config) != ESP_OK) return NULL;

    httpd_uri_t routes[] = {
        {.uri = "/", .method = HTTP_GET, .handler = root_handler},
        {.uri = "/status", .method = HTTP_GET, .handler = status_get_handler},
        {.uri = "/status", .method = HTTP_POST, .handler = status_post_handler},
        {.uri = "/api/status", .method = HTTP_GET, .handler = status_get_handler},
        {.uri = "/api/status", .method = HTTP_POST, .handler = status_post_handler},
        {.uri = "/cmd", .method = HTTP_GET, .handler = cmd_get_handler},
        {.uri = "/cmd", .method = HTTP_POST, .handler = cmd_post_handler},
        {.uri = "/api/cmd", .method = HTTP_GET, .handler = cmd_get_handler},
        {.uri = "/api/cmd", .method = HTTP_POST, .handler = cmd_post_handler},
        {.uri = "/cmd/ack", .method = HTTP_POST, .handler = cmd_ack_handler},
        {.uri = "/api/cmd/ack", .method = HTTP_POST, .handler = cmd_ack_handler},
        {.uri = "/siri", .method = HTTP_GET, .handler = siri_get_handler},
        {.uri = "/api/siri", .method = HTTP_GET, .handler = siri_get_handler},
    };
    for (size_t i = 0; i < sizeof(routes) / sizeof(routes[0]); i++) {
        httpd_register_uri_handler(server, &routes[i]);
    }
    return server;
}

/* ---------------------------------------------------------------- cloud relay */

static char *http_request(esp_http_client_method_t method, const char *path,
                          const char *body, int timeout_ms, int *status_out)
{
    char url[256];
    size_t base_len = strlen(g_cfg.cloud_base);
    while (base_len > 0 && g_cfg.cloud_base[base_len - 1] == '/') base_len--;
    if (snprintf(url, sizeof(url), "%.*s%s", (int)base_len, g_cfg.cloud_base, path) >= (int)sizeof(url)) {
        return NULL;
    }

    esp_http_client_config_t cfg = {
        .url = url,
        .method = method,
        .timeout_ms = timeout_ms,
        .crt_bundle_attach = esp_crt_bundle_attach,
    };
    esp_http_client_handle_t client = esp_http_client_init(&cfg);
    if (!client) return NULL;

    char auth[128];
    snprintf(auth, sizeof(auth), "Bearer %s", g_cfg.device_token);
    esp_http_client_set_header(client, "Authorization", auth);
    if (body) {
        esp_http_client_set_header(client, "Content-Type", "application/json");
    }

    // NOTE: esp_http_client_perform() discards the response body when no
    // event handler is installed (verified on hardware: GET polls came
    // back with status 200 but an empty body, silently dropping every
    // cloud command). Use open/fetch_headers/read instead.
    int body_len = body ? (int)strlen(body) : 0;
    esp_err_t err = esp_http_client_open(client, body_len);
    if (err == ESP_OK && body_len > 0) {
        int written = esp_http_client_write(client, body, body_len);
        if (written < body_len) err = ESP_FAIL;
    }
    int total = -1;
    if (err == ESP_OK) {
        total = esp_http_client_fetch_headers(client);
        if (total < 0) err = ESP_FAIL;
    }
    int status = err == ESP_OK ? esp_http_client_get_status_code(client) : -1;
    if (status_out) *status_out = status;

    char *out = NULL;
    if (err == ESP_OK) {
        int total = esp_http_client_get_content_length(client);
        int cap = total > 0 ? total + 1 : 4096;
        out = malloc(cap);
        if (out) {
            int read_total = 0;
            char chunk[512];
            int r;
            while ((r = esp_http_client_read(client, chunk, sizeof(chunk))) > 0) {
                if (read_total + r + 1 > cap) {
                    cap = (read_total + r + 1) * 2;
                    char *nb = realloc(out, cap);
                    if (!nb) break;
                    out = nb;
                }
                memcpy(out + read_total, chunk, r);
                read_total += r;
            }
            out[read_total] = '\0';
        }
        esp_http_client_close(client);
    }
    esp_http_client_cleanup(client);
    return out;
}

static bool cloud_upload_status(void)
{
    xSemaphoreTake(s_lock, portMAX_DELAY);
    char *pc_copy = s_pc_json ? strdup(s_pc_json) : NULL;
    int64_t pc_received = s_pc_received_ms;
    xSemaphoreGive(s_lock);

    // Only relay the PC status while it is locally fresh. Uploading the
    // cached object after the agent died made the cloud refresh its
    // receipt timestamp every cycle, so the panel/Siri showed ONLINE
    // forever with the PC off (and PC Power took the shutdown branch
    // instead of wake). Stale => omit "pc"; the relay then keeps the
    // last pc_received_ms and the UI correctly goes OFFLINE.
    bool pc_fresh = pc_copy && pc_received > 0 &&
                    (system_now_ms() - pc_received) < 8000;

    cJSON *root = cJSON_CreateObject();
    cJSON *pc = pc_copy ? cJSON_Parse(pc_copy) : NULL;
    free(pc_copy);
    if (pc_fresh && pc) {
        cJSON_AddItemToObject(root, "pc", pc);
    } else if (pc) {
        cJSON_Delete(pc);
    }
    cJSON_AddItemToObject(root, "esp", build_esp_json());

    char *body = cJSON_PrintUnformatted(root);
    cJSON_Delete(root);
    if (!body) return false;

    int status = 0;
    char *resp = http_request(HTTP_METHOD_POST, "/api/status", body, 10000, &status);
    free(body);
    bool ok = resp && status >= 200 && status < 300;
    free(resp);
    return ok;
}

static bool cloud_upload_ack(const char *cmd, const char *result)
{
    cJSON *root = cJSON_CreateObject();
    cJSON_AddStringToObject(root, "comando", cmd);
    cJSON_AddStringToObject(root, "resultado", result);
    char *body = cJSON_PrintUnformatted(root);
    cJSON_Delete(root);
    if (!body) return false;
    int status = 0;
    char *resp = http_request(HTTP_METHOD_POST, "/api/cmd", body, 10000, &status);
    free(body);
    bool ok = resp && status >= 200 && status < 300;
    free(resp);
    return ok;
}

/* Change-detection for uploads: only push state when the PC status
 * actually changed (or as a 15 s heartbeat), instead of blindly every
 * poll cycle. This keeps the cloud freshness age small without
 * hammering the relay. */
static uint32_t s_last_uploaded_hash = 0;
static int64_t s_last_upload_ms = 0;
static int64_t s_last_upload_attempt_ms = 0;

static uint32_t fnv1a(const char *s)
{
    uint32_t h = 2166136261u;
    while (*s) {
        h ^= (unsigned char)*s++;
        h *= 16777619u;
    }
    return h;
}

static void cloud_upload_pending_ack(void)
{
    char cmd[32], res[128];
    uint32_t seq;
    xSemaphoreTake(s_lock, portMAX_DELAY);
    seq = s_ack_seq;
    strlcpy(cmd, s_ack_comando, sizeof(cmd));
    strlcpy(res, s_ack_resultado, sizeof(res));
    xSemaphoreGive(s_lock);

    if (seq == 0 || seq == s_cloud_ack_seq || cmd[0] == '\0') return;
    if (cloud_upload_ack(cmd, res)) {
        s_cloud_ack_seq = seq;
        ESP_LOGI(TAG, "ack uploaded: %s -> %s", cmd, res);
    }
}

static void cloud_poll_task(void *arg)
{
    (void)arg;
    ESP_LOGI(TAG, "cloud poll task starting (base=%s)", g_cfg.cloud_base);
    while (1) {
        if (!s_wifi_connected) {
            vTaskDelay(pdMS_TO_TICKS(1000));
            continue;
        }

        int status = 0;
        char *resp = http_request(HTTP_METHOD_GET, "/api/cmd?wait=20", NULL, 25000, &status);
        s_poll_status = status;
        s_poll_len = resp ? (int)strlen(resp) : -1;
        s_poll_snippet[0] = '\0';
        if (resp) strlcpy(s_poll_snippet, resp, sizeof(s_poll_snippet));
        if (resp && status >= 200 && status < 300) {
            cJSON *j = cJSON_Parse(resp);
            const char *cmd = j ? cJSON_GetStringValue(cJSON_GetObjectItem(j, "comando")) : NULL;
            if (cmd) {
                strlcpy(s_poll_cmd, cmd, sizeof(s_poll_cmd));
            } else {
                ESP_LOGW(TAG, "cloud poll unparseable resp len=%d snippet=%.72s", s_poll_len, s_poll_snippet);
            }
            if (cmd && cmd[0] != '\0' && is_known_command(cmd)) {
                char cmd_copy[32];
                strlcpy(cmd_copy, cmd, sizeof(cmd_copy));
                cJSON_Delete(j);
                j = NULL;
                char result[64] = "";
                route_command(cmd_copy, system_now_ms(), result, sizeof(result));
                ESP_LOGI(TAG, "cloud cmd %s -> %s", cmd_copy, result);
                if (cloud_upload_ack(cmd_copy, result)) {
                    xSemaphoreTake(s_lock, portMAX_DELAY);
                    s_cloud_ack_seq = s_ack_seq;
                    xSemaphoreGive(s_lock);
                }
            }
            if (j) cJSON_Delete(j);
        } else {
            ESP_LOGW(TAG, "cloud poll failed (status=%d)", status);
            vTaskDelay(pdMS_TO_TICKS(3000));
        }
        free(resp);
    }
}

static void cloud_upload_task(void *arg)
{
    (void)arg;
    while (1) {
        if (!s_wifi_connected) {
            vTaskDelay(pdMS_TO_TICKS(1000));
            continue;
        }

        cloud_upload_pending_ack();

        xSemaphoreTake(s_lock, portMAX_DELAY);
        char *copy = s_pc_json ? strdup(s_pc_json) : NULL;
        xSemaphoreGive(s_lock);

        uint32_t h = copy ? fnv1a(copy) : 0;
        bool changed = copy != NULL && h != s_last_uploaded_hash;
        free(copy);

        int64_t now = system_now_ms();
        bool heartbeat = (now - s_last_upload_ms) > 15000;
        if ((changed || heartbeat) && (now - s_last_upload_attempt_ms) > 3000) {
            s_last_upload_attempt_ms = now;
            if (cloud_upload_status()) {
                s_last_uploaded_hash = h;
                s_last_upload_ms = now;
            } else {
                ESP_LOGW(TAG, "cloud status upload failed");
            }
        }
        vTaskDelay(pdMS_TO_TICKS(1000));
    }
}

/* --------------------------------------------------------------------- Wi-Fi */

static void wifi_event_handler(void *arg, esp_event_base_t base, int32_t id, void *data)
{
    if (base == WIFI_EVENT && id == WIFI_EVENT_STA_START) {
        esp_wifi_connect();
    } else if (base == WIFI_EVENT && id == WIFI_EVENT_STA_DISCONNECTED) {
        s_wifi_connected = false;
        xEventGroupClearBits(s_wifi_events, WIFI_CONNECTED_BIT);
        ESP_LOGW(TAG, "wifi disconnected, reconnect task will retry");
    } else if (base == IP_EVENT && id == IP_EVENT_STA_GOT_IP) {
        ip_event_got_ip_t *event = (ip_event_got_ip_t *)data;
        s_wifi_connected = true;
        xEventGroupSetBits(s_wifi_events, WIFI_CONNECTED_BIT);
        ESP_LOGI(TAG, "wifi connected, ip=" IPSTR, IP2STR(&event->ip_info.ip));
    }
}

static void wifi_reconnect_task(void *arg)
{
    (void)arg;
    while (1) {
        if (!s_wifi_connected) {
            esp_err_t err = esp_wifi_connect();
            if (err != ESP_OK && err != ESP_ERR_WIFI_CONN) {
                ESP_LOGW(TAG, "wifi connect retry err=%s", esp_err_to_name(err));
            }
        }
        vTaskDelay(pdMS_TO_TICKS(3000));
    }
}

static esp_err_t wifi_sta_start(void)
{
    esp_netif_create_default_wifi_sta();
    wifi_init_config_t cfg = WIFI_INIT_CONFIG_DEFAULT();
    ESP_RETURN_ON_ERROR(esp_wifi_init(&cfg), TAG, "wifi init");
    esp_event_handler_instance_t inst_any;
    esp_event_handler_instance_t inst_got_ip;
    ESP_RETURN_ON_ERROR(esp_event_handler_instance_register(
        WIFI_EVENT, ESP_EVENT_ANY_ID, &wifi_event_handler, NULL, &inst_any), TAG, "evt wifi");
    ESP_RETURN_ON_ERROR(esp_event_handler_instance_register(
        IP_EVENT, IP_EVENT_STA_GOT_IP, &wifi_event_handler, NULL, &inst_got_ip), TAG, "evt ip");

    wifi_config_t wifi_cfg = {0};
    strlcpy((char *)wifi_cfg.sta.ssid, g_cfg.ssid, sizeof(wifi_cfg.sta.ssid));
    strlcpy((char *)wifi_cfg.sta.password, g_cfg.password, sizeof(wifi_cfg.sta.password));
    wifi_cfg.sta.threshold.authmode = WIFI_AUTH_WPA2_PSK;
    wifi_cfg.sta.pmf_cfg.capable = true;
    wifi_cfg.sta.pmf_cfg.required = false;

    ESP_RETURN_ON_ERROR(esp_wifi_set_mode(WIFI_MODE_STA), TAG, "wifi mode");
    ESP_RETURN_ON_ERROR(esp_wifi_set_config(WIFI_IF_STA, &wifi_cfg), TAG, "wifi config");
    ESP_RETURN_ON_ERROR(esp_wifi_start(), TAG, "wifi start");
    /* Mains-powered 24/7 hub: modem sleep only adds wake latency to
     * long-polls and WoL/cloud replies. Keep the radio fully awake. */
    esp_err_t ps_err = esp_wifi_set_ps(WIFI_PS_NONE);
    if (ps_err != ESP_OK) {
        ESP_LOGW(TAG, "esp_wifi_set_ps(WIFI_PS_NONE) failed: %s", esp_err_to_name(ps_err));
    }
    return ESP_OK;
}

/* --------------------------------------------------------------- provisioning */

static int hex_val(char c)
{
    if (c >= '0' && c <= '9') return c - '0';
    if (c >= 'a' && c <= 'f') return c - 'a' + 10;
    if (c >= 'A' && c <= 'F') return c - 'A' + 10;
    return -1;
}

static void url_decode(const char *src, char *dst, size_t dst_len)
{
    size_t o = 0;
    for (size_t i = 0; src[i] && o + 1 < dst_len; i++) {
        if (src[i] == '%' && hex_val(src[i + 1]) >= 0 && hex_val(src[i + 2]) >= 0) {
            dst[o++] = (char)(hex_val(src[i + 1]) * 16 + hex_val(src[i + 2]));
            i += 2;
        } else if (src[i] == '+') {
            dst[o++] = ' ';
        } else {
            dst[o++] = src[i];
        }
    }
    dst[o] = '\0';
}

static bool form_field(const char *body, const char *key, char *out, size_t out_len)
{
    const char *p = strstr(body, key);
    if (!p) return false;
    p += strlen(key);
    if (*p != '=') return false;
    p++;
    char enc[256];
    size_t n = 0;
    while (p[n] && p[n] != '&' && n + 1 < sizeof(enc)) {
        enc[n] = p[n];
        n++;
    }
    enc[n] = '\0';
    url_decode(enc, out, out_len);
    return true;
}

static void delayed_restart_task(void *arg)
{
    (void)arg;
    vTaskDelay(pdMS_TO_TICKS(1200));
    esp_restart();
}

static esp_err_t prov_root_handler(httpd_req_t *req)
{
    char html[2048];
    snprintf(html, sizeof(html),
             "<!doctype html><meta name=viewport content='width=device-width,initial-scale=1'>"
             "<title>RemoteHub setup</title>"
             "<style>body{font-family:monospace;background:#050505;color:#fafafa;padding:1.5rem}"
             "input{width:100%%;padding:.7rem;margin:.4rem 0 1rem;background:#111;color:#fff;border:1px solid #333;border-radius:.4rem}"
             "button{width:100%%;padding:.8rem;background:#22d3ee;border:0;border-radius:.4rem;font-weight:bold}</style>"
             "<h2>RemoteHub setup</h2>"
             "<form method=post action=/save>"
             "<label>Wi-Fi SSID<input name=ssid required></label>"
             "<label>Wi-Fi password<input name=pass type=password></label>"
             "<label>Cloud URL<input name=cloud value='%s'></label>"
             "<label>Device token (from .secrets/production.env)<input name=token required></label>"
             "<button>Save and restart</button></form>",
             CONFIG_HUB_CLOUD_BASE_URL);
    httpd_resp_set_type(req, "text/html");
    return httpd_resp_send(req, html, strlen(html));
}

static esp_err_t prov_save_handler(httpd_req_t *req)
{
    size_t len = 0;
    char *body = read_body(req, &len);
    if (!body) {
        httpd_resp_send_500(req);
        return ESP_FAIL;
    }
    char ssid[33] = "", pass[65] = "", cloud[128] = "", token[96] = "";
    form_field(body, "ssid", ssid, sizeof(ssid));
    form_field(body, "pass", pass, sizeof(pass));
    form_field(body, "cloud", cloud, sizeof(cloud));
    form_field(body, "token", token, sizeof(token));
    free(body);

    if (ssid[0] == '\0' || token[0] == '\0') {
        httpd_resp_send(req, "ssid and token are required", HTTPD_RESP_USE_STRLEN);
        return ESP_OK;
    }

    nvs_handle_t nvs;
    esp_err_t err = nvs_open("hub", NVS_READWRITE, &nvs);
    if (err == ESP_OK) {
        nvs_set_str(nvs, "ssid", ssid);
        nvs_set_str(nvs, "pass", pass);
        nvs_set_str(nvs, "cloud", cloud[0] ? cloud : CONFIG_HUB_CLOUD_BASE_URL);
        nvs_set_str(nvs, "token", token);
        err = nvs_commit(nvs);
        nvs_close(nvs);
    }
    httpd_resp_set_type(req, "text/html");
    esp_err_t sent = httpd_resp_send(
        req,
        err == ESP_OK ? "<h2>Saved. Restarting...</h2>"
                      : "<h2>Error saving. Check serial log.</h2>",
        HTTPD_RESP_USE_STRLEN);
    if (err == ESP_OK) {
        xTaskCreate(delayed_restart_task, "restart", 2048, NULL, 5, NULL);
    } else {
        ESP_LOGE(TAG, "provision save failed: %s", esp_err_to_name(err));
    }
    return sent;
}

static void provisioning_mode(void)
{
    ESP_LOGW(TAG, "no hub config in NVS: starting AP provisioning (RemoteHub-Setup)");
    ESP_ERROR_CHECK(esp_netif_init());
    ESP_ERROR_CHECK(esp_event_loop_create_default());
    esp_netif_create_default_wifi_ap();
    wifi_init_config_t cfg = WIFI_INIT_CONFIG_DEFAULT();
    esp_wifi_init(&cfg);
    wifi_config_t ap_cfg = {0};
    memcpy(ap_cfg.ap.ssid, "RemoteHub-Setup", strlen("RemoteHub-Setup"));
    ap_cfg.ap.ssid_len = strlen("RemoteHub-Setup");
    ap_cfg.ap.channel = 1;
    ap_cfg.ap.max_connection = 4;
    ap_cfg.ap.authmode = WIFI_AUTH_OPEN;
    esp_wifi_set_mode(WIFI_MODE_AP);
    esp_wifi_set_config(WIFI_IF_AP, &ap_cfg);
    esp_wifi_start();

    httpd_handle_t server = NULL;
    httpd_config_t hcfg = HTTPD_DEFAULT_CONFIG();
    if (httpd_start(&server, &hcfg) == ESP_OK) {
        httpd_uri_t root = {.uri = "/", .method = HTTP_GET, .handler = prov_root_handler};
        httpd_uri_t save = {.uri = "/save", .method = HTTP_POST, .handler = prov_save_handler};
        httpd_register_uri_handler(server, &root);
        httpd_register_uri_handler(server, &save);
    }
    while (1) {
        vTaskDelay(pdMS_TO_TICKS(1000));
    }
}

/* ----------------------------------------------------------------------- main */

void app_main(void)
{
    esp_err_t nvs_err = nvs_flash_init();
    if (nvs_err == ESP_ERR_NVS_NO_FREE_PAGES || nvs_err == ESP_ERR_NVS_NEW_VERSION_FOUND) {
        ESP_ERROR_CHECK(nvs_flash_erase());
        ESP_ERROR_CHECK(nvs_flash_init());
    } else {
        ESP_ERROR_CHECK(nvs_err);
    }

    s_lock = xSemaphoreCreateMutex();
    s_ir_lock = xSemaphoreCreateMutex();
    s_pc_cmd_sem = xSemaphoreCreateBinary();
    s_wifi_events = xEventGroupCreate();

    load_config();

    esp_err_t ir_err = ir_init();
    if (ir_err != ESP_OK) {
        ESP_LOGW(TAG, "IR init failed (continuing without IR): %s", esp_err_to_name(ir_err));
    }

    if (!config_complete()) {
        provisioning_mode();
        return;
    }

    ESP_ERROR_CHECK(esp_netif_init());
    ESP_ERROR_CHECK(esp_event_loop_create_default());
    ESP_ERROR_CHECK(wifi_sta_start());
    xTaskCreate(wifi_reconnect_task, "wifi_reconnect", 4096, NULL, 5, NULL);

    xEventGroupWaitBits(s_wifi_events, WIFI_CONNECTED_BIT, pdFALSE, pdTRUE, portMAX_DELAY);

    ESP_ERROR_CHECK(mdns_init());
    mdns_hostname_set("panel");
    mdns_service_add(NULL, "_http", "_tcp", 80, NULL, 0);

    httpd_handle_t server = start_http_server();
    if (!server) {
        ESP_LOGE(TAG, "local http server failed to start");
    }

    xTaskCreate(cloud_poll_task, "cloud_poll", 12288, NULL, 5, NULL);
    xTaskCreate(cloud_upload_task, "cloud_upload", 12288, NULL, 4, NULL);
    ESP_LOGI(TAG, "hub ready: local panel API on panel.local, cloud=%s", g_cfg.cloud_base);
}
