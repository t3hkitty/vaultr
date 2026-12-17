-- koreader/patches/2-anymd-quick-send.lua
-- AnyMD / Vaultr Quick-Send User Patch for KOReader
-- Hooks into both Highlight Popup Menu and Top Tools Menu to push highlights or reading progress via WebDAV.

local InfoMessage = require("ui/widget/infomessage")
local InputDialog = require("ui/widget/inputdialog")
local LuaSettings = require("luasettings")
local NetworkMgr = require("ui/network/manager")
local ReaderHighlight = require("apps/reader/modules/readerhighlight")
local ReaderMenu = require("apps/reader/modules/readermenu")
local UIManager = require("ui/uimanager")
local http = require("socket.http")
local ltn12 = require("ltn12")
local mime = require("mime")
local util = require("util")
local _ = require("gettext")

local CONFIG_PATH = require("datastorage"):getSettingsDir() .. "/anymd_webdav.lua"

local DEFAULT_CONFIG = {
    webdav_base_url = "http://192.168.1.100:8088/Daily%20Logs", -- Point to VaultrDAV / rclone WebDAV daily log root
    username = "",
    password = "",
    tz_offset_hours = -8, -- Pacific Standard Time (-08:00)
    tz_label = "-08:00",
    default_tags = "jrnlr, koreader, reading",
}

local function loadConfig()
    local settings = LuaSettings:open(CONFIG_PATH)
    local cfg = {}
    for k, v in pairs(DEFAULT_CONFIG) do
        local saved = settings:readSetting(k)
        cfg[k] = (saved ~= nil) and saved or v
    end
    return cfg, settings
end

local function saveConfig(cfg)
    local settings = LuaSettings:open(CONFIG_PATH)
    for k, v in pairs(cfg) do
        settings:saveSetting(k, v)
    end
    settings:flush()
end

-- Deterministic Pacific Time [YYYYMMDD-HHMM] and YYYY-MM-DD formatter
local function getPacificTimestamps(offset_hours)
    local utc_now = os.time(os.date("!*t"))
    local local_ts = utc_now + (offset_hours * 3600)
    local t = os.date("!*t", local_ts)
    local date_str = string.format("%04d-%02d-%02d", t.year, t.month, t.day)
    local zettel_id = string.format("%04d%02d%02d-%02d%02d", t.year, t.month, t.day, t.hour, t.min)
    local hhmm = string.format("%02d:%02d", t.hour, t.min)
    return date_str, zettel_id, hhmm
end

local function shortHash(str)
    local h = 5381
    for i = 1, #str do
        h = ((h * 33) + str:byte(i)) % 0xFFFFFFFF
    end
    return string.format("%08x", h)
end

local function buildAuthHeaders(cfg)
    local headers = {
        ["User-Agent"] = "KOReader-AnyMD-QuickSend/1.1",
    }
    if cfg.username and cfg.username ~= "" then
        local token = mime.b64(cfg.username .. ":" .. (cfg.password or ""))
        headers["Authorization"] = "Basic " .. token
    end
    return headers
end

-- Reads existing YYYY-MM-DD.md (if any) via WebDAV GET and atomically PUTs the appended file
local function appendEntryToWebDAV(cfg, filename, markdown_line)
    local base = cfg.webdav_base_url:gsub("/+$", "")
    local target_url = base .. "/" .. filename

    local existing_chunks = {}
    local get_headers = buildAuthHeaders(cfg)
    local _, get_code = http.request({
        url = target_url,
        method = "GET",
        headers = get_headers,
        sink = ltn12.sink.table(existing_chunks),
    })

    local body = ""
    if get_code == 200 then
        body = table.concat(existing_chunks)
        if body ~= "" and not body:match("\n$") then
            body = body .. "\n"
        end
    elseif get_code ~= 404 then
        return false, string.format("WebDAV GET failed (HTTP %s)", tostring(get_code))
    end

    local updated_body = body .. markdown_line .. "\n"

    local put_headers = buildAuthHeaders(cfg)
    put_headers["Content-Type"] = "text/markdown; charset=utf-8"
    put_headers["Content-Length"] = tostring(#updated_body)

    local resp_chunks = {}
    local _, put_code = http.request({
        url = target_url,
        method = "PUT",
        headers = put_headers,
        source = ltn12.source.string(updated_body),
        sink = ltn12.sink.table(resp_chunks),
    })

    if put_code == 200 or put_code == 201 or put_code == 204 then
        return true, filename
    end
    return false, string.format("WebDAV PUT failed (HTTP %s)", tostring(put_code))
end

local function formatAnyMDEntry(ui, selected_text, user_note, cfg)
    local date_str, zettel_id, hhmm = getPacificTimestamps(cfg.tz_offset_hours)
    local doc_props = ui.doc_props or {}
    local title = doc_props.display_title or doc_props.title or "Untitled Book"
    local author = doc_props.authors or ""
    if author ~= "" then
        title = title .. " — " .. author
    end

    local current_page = 0
    local total_pages = 1
    local pct = 0
    if ui.document and ui.view and ui.view.state and ui.view.state.page then
        current_page = ui.view.state.page
        total_pages = math.max(1, ui.document:getPageCount() or 1)
        pct = math.floor((current_page / total_pages) * 100 + 0.5)
    end

    local md5 = (ui.doc_settings and ui.doc_settings:readSetting("partial_md5_checksum")) or "unknown"
    local clean_quote = util.trim(selected_text or ""):gsub("%s+", " ")
    local event_hash = shortHash(zettel_id .. clean_quote .. title .. tostring(current_page))

    local note_suffix = ""
    if user_note and util.trim(user_note) ~= "" then
        note_suffix = string.format(" — *Note: %s*", util.trim(user_note))
    end

    local entry
    if clean_quote ~= "" then
        entry = string.format(
            "- **%s** `[%s]` — 🙂📚 **KOReader Highlight** (*%s* • p.%d/%d (%d%%) • `md5:%s`): \"> %s\"%s #%s #highlight <!-- id:kr_%s -->",
            hhmm,
            zettel_id,
            title,
            current_page,
            total_pages,
            pct,
            md5:sub(1, 8),
            clean_quote,
            note_suffix,
            cfg.default_tags:gsub(",%s*", " #"),
            event_hash
        )
    else
        entry = string.format(
            "- **%s** `[%s]` — 🙂📖 **KOReader Progress** (*%s* • p.%d/%d (%d%%) • `md5:%s`)%s #%s #progress <!-- id:kr_%s -->",
            hhmm,
            zettel_id,
            title,
            current_page,
            total_pages,
            pct,
            md5:sub(1, 8),
            note_suffix,
            cfg.default_tags:gsub(",%s*", " #"),
            event_hash
        )
    end

    return date_str .. ".md", entry
end

local function showWebDAVConfigDialog()
    local cfg = loadConfig()
    local dlg
    dlg = InputDialog:new{
        title = _("AnyMD WebDAV Endpoint"),
        input = cfg.webdav_base_url,
        input_hint = "http://192.168.1.100:8088/Daily%20Logs",
        description = _("Target WebDAV folder where YYYY-MM-DD.md daily logs live."),
        buttons = {
            {
                {
                    text = _("Cancel"),
                    id = "close",
                    callback = function()
                        UIManager:close(dlg)
                    end,
                },
                {
                    text = _("Set Credentials"),
                    callback = function()
                        cfg.webdav_base_url = dlg:getInputText()
                        saveConfig(cfg)
                        UIManager:close(dlg)
                        local cred_dlg
                        cred_dlg = InputDialog:new{
                            title = _("WebDAV Basic Auth (user:pass)"),
                            input = (cfg.username ~= "" and (cfg.username .. ":" .. cfg.password)) or "",
                            input_hint = "username:password (leave blank if none)",
                            buttons = {
                                {
                                    {
                                        text = _("Save"),
                                        is_enter_default = true,
                                        callback = function()
                                            local raw = cred_dlg:getInputText()
                                            local u, p = raw:match("^([^:]+):(.*)$")
                                            cfg.username = u or ""
                                            cfg.password = p or ""
                                            saveConfig(cfg)
                                            UIManager:close(cred_dlg)
                                            UIManager:show(InfoMessage:new{
                                                text = _("AnyMD WebDAV settings saved."),
                                                timeout = 2,
                                            })
                                        end,
                                    },
                                },
                            },
                        }
                        UIManager:show(cred_dlg)
                        cred_dlg:onShowKeyboard()
                    end,
                },
                {
                    text = _("Save URL"),
                    is_enter_default = true,
                    callback = function()
                        cfg.webdav_base_url = dlg:getInputText()
                        saveConfig(cfg)
                        UIManager:close(dlg)
                        UIManager:show(InfoMessage:new{
                            text = _("AnyMD WebDAV URL saved."),
                            timeout = 2,
                        })
                    end,
                },
            },
        },
    }
    UIManager:show(dlg)
    dlg:onShowKeyboard()
end

local function promptAndPushEntry(ui, selected_text)
    local cfg = loadConfig()
    local is_highlight = (selected_text ~= nil and util.trim(selected_text) ~= "")
    local dialog_title = is_highlight and _("Send Highlight to AnyMD") or _("Log Reading Progress to AnyMD")
    local hint_text = is_highlight
        and _("Optional reaction / Zettel note...")
        or _("Optional session note (e.g., Finished chapter 12)...")

    local note_dlg
    note_dlg = InputDialog:new{
        title = dialog_title,
        input = "",
        input_hint = hint_text,
        buttons = {
            {
                {
                    text = _("Cancel"),
                    id = "close",
                    callback = function()
                        UIManager:close(note_dlg)
                    end,
                },
                {
                    text = _("WebDAV Setup"),
                    callback = function()
                        UIManager:close(note_dlg)
                        showWebDAVConfigDialog()
                    end,
                },
                {
                    text = _("Send to AnyMD"),
                    is_enter_default = true,
                    callback = function()
                        local user_note = note_dlg:getInputText()
                        UIManager:close(note_dlg)
                        local latest_cfg = loadConfig()
                        local filename, entry_line = formatAnyMDEntry(ui, selected_text, user_note, latest_cfg)
                        NetworkMgr:runWhenOnline(function()
                            local ok, detail = appendEntryToWebDAV(latest_cfg, filename, entry_line)
                            if ok then
                                UIManager:show(InfoMessage:new{
                                    text = string.format(_("Sent to AnyMD (%s) 🐱"), tostring(detail)),
                                    timeout = 2,
                                })
                            else
                                UIManager:show(InfoMessage:new{
                                    text = string.format(_("AnyMD Quick-Send failed:\n%s"), tostring(detail)),
                                    timeout = 4,
                                })
                            end
                        end)
                    end,
                },
            },
        },
    }
    UIManager:show(note_dlg)
    note_dlg:onShowKeyboard()
end

-- Hook 1: Highlight Popup Menu ("Send to AnyMD")
local orig_ReaderHighlight_init = ReaderHighlight.init
function ReaderHighlight:init()
    orig_ReaderHighlight_init(self)
    self:addToHighlightDialog("99_anymd_quick_send", function(this)
        return {
            text = _("Send to AnyMD"),
            enabled = true,
            callback = function()
                local quote = (this.selected_text and this.selected_text.text) or ""
                this:onClose()
                promptAndPushEntry(this.ui, quote)
            end,
        }
    end)
end

-- Hook 2: Top Tools Menu ("AnyMD Quick-Send")
local orig_ReaderMenu_setUpdateItemTable = ReaderMenu.setUpdateItemTable
function ReaderMenu:setUpdateItemTable()
    orig_ReaderMenu_setUpdateItemTable(self)
    if self.tab_item_table and self.tab_item_table[4] then
        table.insert(self.tab_item_table[4], {
            text = _("AnyMD Quick-Send"),
            sub_item_table = {
                {
                    text = _("Log Reading Progress to AnyMD"),
                    callback = function()
                        promptAndPushEntry(self.ui, nil)
                    end,
                },
                {
                    text = _("Configure AnyMD WebDAV..."),
                    callback = function()
                        showWebDAVConfigDialog()
                    end,
                },
            },
        })
    end
end
