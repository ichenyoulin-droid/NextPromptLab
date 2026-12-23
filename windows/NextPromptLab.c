// NextPromptLab 0.9.2: native Windows entry manager and launcher.
#ifndef UNICODE
#define UNICODE
#endif
#define _UNICODE
#define WIN32_LEAN_AND_MEAN
#define _WIN32_WINNT 0x0A00
#include <windows.h>
#include <commctrl.h>
#include <shellapi.h>
#include <tlhelp32.h>
#include <stdint.h>
#include <stdio.h>
#include <wchar.h>

#define PATH_CAP 32768
#define COMMAND_CAP 32768
#define PROCESS_TIMER 1
#define PACKAGE_PREFIX L"OpenAI.Codex_"
#define PACKAGE_REPOSITORY L"Software\\Classes\\Local Settings\\Software\\Microsoft\\Windows\\CurrentVersion\\AppModel\\Repository\\Packages"

enum result_code {
    NPL_INSTALLED = 0,
    NPL_ORIGINAL = 10,
    NPL_PENDING = 11,
    NPL_CONFLICT = 12,
    NPL_NO_APP = 14,
    NPL_IO_ERROR = 15,
    NPL_PREREQUISITE = 16,
    NPL_RUNNING = 20,
    NPL_UNSUPPORTED_VERSION = 21,
    NPL_INVALID = 64
};

enum control_id {
    ID_PACKAGE = 100,
    ID_PATH = 101,
    ID_STATE = 102,
    ID_INSTALL = 201,
    ID_RESTORE = 202,
    ID_LAUNCH = 203
};

typedef struct version_number {
    unsigned int part[4];
} version_number;

typedef struct package_info {
    version_number number;
    wchar_t version[64];
    wchar_t root[PATH_CAP];
    wchar_t executable[PATH_CAP];
} package_info;

static wchar_t g_self[PATH_CAP];
static wchar_t g_directory[PATH_CAP];
static HWND g_package_label;
static HWND g_path_label;
static HWND g_state_label;
static HWND g_process_label;
static HWND g_install_button;
static HWND g_restore_button;
static HWND g_launch_button;
static HFONT g_title_font;
static HFONT g_body_font;
static package_info g_package;
static int g_package_found;
static int g_compatibility = -1;
static HANDLE g_compatibility_process;
static HANDLE g_compatibility_job;
static ULONGLONG g_check_started;
static wchar_t g_checked_version[64];
static wchar_t g_checked_root[PATH_CAP];
static int g_shortcut_state = NPL_IO_ERROR;
static int g_codex_running;

// The desktop application is ChatGPT.exe. A codex.exe CLI session does not
// indicate a running desktop instance. An enumeration failure blocks restore.
static int codex_running(void) {
    HANDLE snapshot = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
    if (snapshot == INVALID_HANDLE_VALUE) return -1;
    PROCESSENTRY32W entry;
    ZeroMemory(&entry, sizeof entry);
    entry.dwSize = sizeof entry;
    if (!Process32FirstW(snapshot, &entry)) {
        DWORD error = GetLastError();
        CloseHandle(snapshot);
        return error == ERROR_NO_MORE_FILES ? 0 : -1;
    }
    do {
        if (!_wcsicmp(entry.szExeFile, L"ChatGPT.exe")) {
            CloseHandle(snapshot);
            return 1;
        }
    } while (Process32NextW(snapshot, &entry));
    DWORD error = GetLastError();
    CloseHandle(snapshot);
    return error == ERROR_NO_MORE_FILES ? 0 : -1;
}

static int regular_file(const wchar_t *path) {
    DWORD attributes = GetFileAttributesW(path);
    return attributes != INVALID_FILE_ATTRIBUTES
        && !(attributes & (FILE_ATTRIBUTE_DIRECTORY | FILE_ATTRIBUTE_REPARSE_POINT));
}

static int initialize_paths(void) {
    DWORD length = GetModuleFileNameW(NULL, g_self, PATH_CAP);
    if (!length || length >= PATH_CAP) return 0;
    wcscpy(g_directory, g_self);
    wchar_t *slash = wcsrchr(g_directory, L'\\');
    if (!slash) return 0;
    *slash = 0;
    return 1;
}

static int parse_version(const wchar_t *key_name, version_number *number, wchar_t *text, size_t text_count) {
    const size_t prefix_length = wcslen(PACKAGE_PREFIX);
    if (wcsncmp(key_name, PACKAGE_PREFIX, prefix_length)) return 0;
    const wchar_t *start = key_name + prefix_length;
    const wchar_t *separator = wcschr(start, L'_');
    if (!separator || wcsncmp(separator, L"_x64__", 6)) return 0;
    size_t length = (size_t)(separator - start);
    if (!length || length >= 64 || length >= text_count) return 0;
    wchar_t version[64];
    wmemcpy(version, start, length);
    version[length] = 0;
    wchar_t extra = 0;
    int fields = swscanf(version, L"%u.%u.%u.%u%lc",
        &number->part[0], &number->part[1], &number->part[2], &number->part[3], &extra);
    if (fields != 4) return 0;
    wcscpy(text, version);
    return 1;
}

static int newer_version(const version_number *left, const version_number *right) {
    for (size_t index = 0; index < 4; ++index) {
        if (left->part[index] != right->part[index])
            return left->part[index] > right->part[index];
    }
    return 0;
}

static int detect_codex(package_info *result) {
    HKEY repository = NULL;
    if (RegOpenKeyExW(HKEY_CURRENT_USER, PACKAGE_REPOSITORY, 0, KEY_READ, &repository) != ERROR_SUCCESS)
        return 0;
    package_info best;
    ZeroMemory(&best, sizeof best);
    int found = 0;
    for (DWORD index = 0;; ++index) {
        wchar_t key_name[512];
        DWORD key_length = (DWORD)(sizeof key_name / sizeof key_name[0]);
        LONG enumerated = RegEnumKeyExW(repository, index, key_name, &key_length, NULL, NULL, NULL, NULL);
        if (enumerated == ERROR_NO_MORE_ITEMS) break;
        if (enumerated != ERROR_SUCCESS) continue;
        version_number candidate_number;
        wchar_t candidate_version[64];
        if (!parse_version(key_name, &candidate_number, candidate_version,
                           sizeof candidate_version / sizeof candidate_version[0])) continue;
        HKEY package_key = NULL;
        if (RegOpenKeyExW(repository, key_name, 0, KEY_QUERY_VALUE, &package_key) != ERROR_SUCCESS)
            continue;
        wchar_t root[PATH_CAP];
        DWORD bytes = sizeof root;
        LONG queried = RegGetValueW(package_key, NULL, L"PackageRootFolder", RRF_RT_REG_SZ,
                                    NULL, root, &bytes);
        RegCloseKey(package_key);
        if (queried != ERROR_SUCCESS || !*root) continue;
        wchar_t executable[PATH_CAP];
        int count = swprintf(executable, PATH_CAP, L"%ls\\app\\ChatGPT.exe", root);
        if (count < 0 || count >= PATH_CAP || !regular_file(executable)) continue;
        if (!found || newer_version(&candidate_number, &best.number)) {
            found = 1;
            best.number = candidate_number;
            wcscpy(best.version, candidate_version);
            wcscpy(best.root, root);
            wcscpy(best.executable, executable);
        }
    }
    RegCloseKey(repository);
    if (found) *result = best;
    return found;
}

static int script_path(wchar_t *path) {
    int count = swprintf(path, PATH_CAP, L"%ls\\windows\\NextPromptLab.ps1", g_directory);
    return count > 0 && count < PATH_CAP && regular_file(path);
}

static int powershell_path(wchar_t *path) {
    wchar_t system_directory[PATH_CAP];
    UINT length = GetSystemDirectoryW(system_directory, PATH_CAP);
    if (!length || length >= PATH_CAP) return 0;
    int count = swprintf(path, PATH_CAP,
        L"%ls\\WindowsPowerShell\\v1.0\\powershell.exe", system_directory);
    return count > 0 && count < PATH_CAP && regular_file(path);
}

static HANDLE start_script(const wchar_t *action) {
    wchar_t script[PATH_CAP];
    wchar_t powershell[PATH_CAP];
    wchar_t command[COMMAND_CAP];
    if (!script_path(script) || !powershell_path(powershell)) return NULL;
    int length = swprintf(command, COMMAND_CAP,
        L"\"%ls\" -WindowStyle Hidden -ExecutionPolicy Bypass -File \"%ls\" %ls",
        powershell, script, action);
    if (length < 0 || length >= COMMAND_CAP) return NULL;
    STARTUPINFOW startup;
    PROCESS_INFORMATION process;
    ZeroMemory(&startup, sizeof startup);
    ZeroMemory(&process, sizeof process);
    startup.cb = sizeof startup;
    startup.dwFlags = STARTF_USESHOWWINDOW;
    startup.wShowWindow = SW_HIDE;
    int checking = !wcscmp(action, L"-Compatibility");
    HANDLE job = NULL;
    if (checking) {
        job = CreateJobObjectW(NULL, NULL);
        JOBOBJECT_EXTENDED_LIMIT_INFORMATION limits = {0};
        limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        if (!job || !SetInformationJobObject(job, JobObjectExtendedLimitInformation, &limits, sizeof limits)) {
            if (job) CloseHandle(job);
            return NULL;
        }
    }
    if (!CreateProcessW(powershell, command, NULL, NULL, FALSE,
                        CREATE_NO_WINDOW | CREATE_UNICODE_ENVIRONMENT | (checking ? CREATE_SUSPENDED : 0),
                        NULL, g_directory, &startup, &process)) {
        if (job) CloseHandle(job);
        return NULL;
    }
    if (checking && (!AssignProcessToJobObject(job, process.hProcess)
        || ResumeThread(process.hThread) == (DWORD)-1)) {
        TerminateProcess(process.hProcess, NPL_IO_ERROR);
        CloseHandle(process.hThread);
        CloseHandle(process.hProcess);
        CloseHandle(job);
        return NULL;
    }
    if (checking) g_compatibility_job = job;
    CloseHandle(process.hThread);
    return process.hProcess;
}

static int run_script(const wchar_t *action) {
    HANDLE process = start_script(action);
    if (!process) return NPL_IO_ERROR;
    DWORD waited = WaitForSingleObject(process, INFINITE);
    DWORD exit_code = NPL_IO_ERROR;
    if (waited == WAIT_OBJECT_0 && !GetExitCodeProcess(process, &exit_code))
        exit_code = NPL_IO_ERROR;
    CloseHandle(process);
    return exit_code <= 255 ? (int)exit_code : NPL_IO_ERROR;
}

static int unit(int value) {
    UINT dpi = GetDpiForSystem();
    return MulDiv(value, dpi ? (int)dpi : 96, 96);
}

static HWND add_control(HWND parent, const wchar_t *class_name, const wchar_t *text,
                        int x, int y, int width, int height, int id, DWORD style, HFONT font) {
    HWND control = CreateWindowExW(0, class_name, text, WS_CHILD | WS_VISIBLE | style,
        unit(x), unit(y), unit(width), unit(height), parent, (HMENU)(INT_PTR)id, NULL, NULL);
    if (control && font) SendMessageW(control, WM_SETFONT, (WPARAM)font, TRUE);
    return control;
}

static const wchar_t *state_text(int state) {
    switch (state) {
    case NPL_INSTALLED: return L"入口管理已启用；可重新扫描并接管新增的快捷方式";
    case NPL_ORIGINAL: return L"未安装：当前保留原始 ChatGPT 快捷方式";
    case NPL_PENDING: return L"入口操作未完成：可重试安装或还原原入口";
    case NPL_CONFLICT: return L"检测到冲突：入口在安装后被其他程序修改，未覆盖";
    case NPL_NO_APP: return L"未检测到 OpenAI.Codex 主应用包";
    default: return L"无法读取快捷方式状态";
    }
}

static void refresh_process_state(void) {
    g_codex_running = codex_running();
    EnableWindow(g_restore_button, (g_shortcut_state == NPL_INSTALLED || g_shortcut_state == NPL_PENDING) && g_codex_running == 0);
    SetWindowTextW(g_process_label, g_codex_running > 0
        ? L"Codex 正在运行：退出后才能还原原入口。"
        : g_codex_running < 0
            ? L"进程状态检查失败，暂时禁用还原；稍后会自动重试。"
            : L"安装扫描桌面、开始菜单及任务栏；还原逐项恢复原入口。");
}

static void render_package_state(void) {
    wchar_t package_text[256];
    if (g_package_found && g_compatibility == -1)
        swprintf(package_text, sizeof package_text / sizeof package_text[0],
                 L"Codex %ls：正在自动检查兼容性…", g_package.version);
    else if (g_package_found && g_compatibility == NPL_UNSUPPORTED_VERSION)
        swprintf(package_text, sizeof package_text / sizeof package_text[0],
                 L"Codex %ls：未确认兼容，请更新 NextPromptLab", g_package.version);
    else if (g_package_found && g_compatibility == NPL_INSTALLED)
        swprintf(package_text, sizeof package_text / sizeof package_text[0],
                 L"Codex %ls：结构检查通过，启动时继续验证接口", g_package.version);
    else if (g_package_found)
        swprintf(package_text, sizeof package_text / sizeof package_text[0],
                 L"Codex %ls：检查未完成，请检查 Node.js 与程序文件", g_package.version);
    else
        wcscpy(package_text, L"检测到 Codex：未安装或包注册不可用");
    SetWindowTextW(g_package_label, package_text);
    SetWindowTextW(g_path_label, g_package_found ? g_package.root : L"—");
    EnableWindow(g_install_button, g_package_found && g_compatibility == NPL_INSTALLED && g_shortcut_state != NPL_CONFLICT);
    EnableWindow(g_launch_button, g_package_found);
    SetWindowTextW(g_launch_button, g_package_found && g_compatibility == NPL_UNSUPPORTED_VERSION
        ? L"启动原版 Codex" : L"启动 Codex");
}

static void begin_compatibility_check(void) {
    if (!g_package_found || g_compatibility_process) return;
    wcscpy(g_checked_version, g_package.version);
    wcscpy(g_checked_root, g_package.root);
    g_compatibility = -1;
    g_check_started = GetTickCount64();
    g_compatibility_process = start_script(L"-Compatibility");
    if (!g_compatibility_process) g_compatibility = NPL_IO_ERROR;
}

static void refresh_package_state(void) {
    package_info current = {0};
    int found = detect_codex(&current);
    int changed = found != g_package_found || wcscmp(current.version, g_package.version)
        || wcscmp(current.root, g_package.root);
    g_package = current;
    g_package_found = found;
    if (changed) g_compatibility = -1;
    if (g_compatibility == -1) begin_compatibility_check();
    render_package_state();
}

static void poll_compatibility(void) {
    if (!g_compatibility_process) return;
    DWORD result = NPL_IO_ERROR;
    if (!GetExitCodeProcess(g_compatibility_process, &result)) result = NPL_IO_ERROR;
    if (result == STILL_ACTIVE) {
        if (GetTickCount64() - g_check_started < 30000) return;
        result = NPL_IO_ERROR;
    }
    if (g_compatibility_job) CloseHandle(g_compatibility_job);
    g_compatibility_job = NULL;
    CloseHandle(g_compatibility_process);
    g_compatibility_process = NULL;
    package_info current = {0};
    g_package_found = detect_codex(&current);
    g_package = current;
    if (g_package_found && !wcscmp(current.version, g_checked_version)
        && !wcscmp(current.root, g_checked_root))
        g_compatibility = result <= 255 ? (int)result : NPL_IO_ERROR;
    else {
        g_compatibility = -1;
        begin_compatibility_check();
    }
    render_package_state();
}

static void refresh_status(void) {
    g_shortcut_state = run_script(L"-Status");
    refresh_package_state();
    SetWindowTextW(g_state_label, state_text(g_shortcut_state));
    refresh_process_state();
}

static const wchar_t *error_text(int code) {
    switch (code) {
    case NPL_CONFLICT:
        return L"快捷方式或备份已被其他程序修改。NextPromptLab 没有覆盖它，请先检查当前入口。";
    case NPL_NO_APP:
        return L"未检测到 OpenAI.Codex 主应用包。";
    case NPL_PENDING:
        return L"上次安装尚未完成，可以再次点击安装。";
    case NPL_ORIGINAL:
        return L"当前仍是原始入口。";
    case NPL_PREREQUISITE:
        return L"运行环境检查未通过。需要 Node.js 24 或更新版本，以及完整的 NextPromptLab 文件。请查看 NextPromptLab 日志中的具体原因。";
    case NPL_RUNNING:
        return L"Codex 正在运行，请完全退出后再还原原入口。";
    case NPL_UNSUPPORTED_VERSION:
        return L"兼容性检查未通过，预测服务没有启动。未找到当前适配器所需的结构，请更新 NextPromptLab。";
    default:
        return L"操作没有完成。请检查开始菜单入口、备份目录和日志。";
    }
}

static void recommend_entrances(HWND window) {
    int status = run_script(L"-EntranceStatus");
    if (status < 32 || status > 35) return;
    if ((status & 1) && MessageBoxW(window,
        L"没有检测到桌面上的 Codex 快捷方式。是否创建一个预测入口？",
        L"推荐创建桌面入口", MB_YESNO | MB_DEFBUTTON2 | MB_ICONQUESTION) == IDYES) {
        int result = run_script(L"-CreateDesktop");
        if (result != NPL_INSTALLED)
            MessageBoxW(window, error_text(result), L"NextPromptLab", MB_OK | MB_ICONWARNING);
    }
    if ((status & 2) && MessageBoxW(window,
        L"没有检测到任务栏上的 Codex 快捷方式。是否准备可固定入口并打开所在位置，由你右键固定到任务栏？",
        L"推荐创建任务栏入口", MB_YESNO | MB_DEFBUTTON2 | MB_ICONQUESTION) == IDYES) {
        int result = run_script(L"-OpenPinEntry");
        if (result != NPL_INSTALLED)
            MessageBoxW(window, error_text(result), L"NextPromptLab", MB_OK | MB_ICONWARNING);
    }
}

static int launch_codex(void) {
    int result = run_script(L"-Launch");
    if (result != NPL_UNSUPPORTED_VERSION) return result;
    if (MessageBoxW(NULL,
        L"兼容性检查未通过，预测服务没有启动。请更新 NextPromptLab。\n\n是否直接打开原版 Codex？",
        L"NextPromptLab · 兼容性检查", MB_YESNO | MB_DEFBUTTON2 | MB_ICONWARNING) != IDYES)
        return result;
    result = run_script(L"-LaunchOriginal");
    if (result != NPL_INSTALLED)
        MessageBoxW(NULL, error_text(result), L"NextPromptLab", MB_OK | MB_ICONWARNING);
    return result;
}

static int spawn_launcher(void) {
    wchar_t command[COMMAND_CAP];
    int count = swprintf(command, COMMAND_CAP, L"\"%ls\" --launch-codex", g_self);
    if (count < 0 || count >= COMMAND_CAP) return 0;
    STARTUPINFOW startup;
    PROCESS_INFORMATION process;
    ZeroMemory(&startup, sizeof startup);
    ZeroMemory(&process, sizeof process);
    startup.cb = sizeof startup;
    startup.dwFlags = STARTF_USESHOWWINDOW;
    startup.wShowWindow = SW_HIDE;
    if (!CreateProcessW(g_self, command, NULL, NULL, FALSE,
                        CREATE_NO_WINDOW | CREATE_UNICODE_ENVIRONMENT,
                        NULL, g_directory, &startup, &process)) return 0;
    CloseHandle(process.hThread);
    CloseHandle(process.hProcess);
    return 1;
}

static LRESULT CALLBACK window_proc(HWND window, UINT message, WPARAM wparam, LPARAM lparam) {
    switch (message) {
    case WM_CREATE:
        g_title_font = CreateFontW(-unit(24), 0, 0, 0, FW_BOLD, FALSE, FALSE, FALSE,
            DEFAULT_CHARSET, OUT_DEFAULT_PRECIS, CLIP_DEFAULT_PRECIS, CLEARTYPE_QUALITY,
            DEFAULT_PITCH, L"Microsoft YaHei UI");
        g_body_font = CreateFontW(-unit(15), 0, 0, 0, FW_NORMAL, FALSE, FALSE, FALSE,
            DEFAULT_CHARSET, OUT_DEFAULT_PRECIS, CLIP_DEFAULT_PRECIS, CLEARTYPE_QUALITY,
            DEFAULT_PITCH, L"Microsoft YaHei UI");
        add_control(window, L"STATIC", L"NextPromptLab", 24, 18, 620, 38, 1, 0, g_title_font);
        g_package_label = add_control(window, L"STATIC", L"正在检测 Codex…", 24, 66, 620, 27,
                                      ID_PACKAGE, 0, g_body_font);
        g_path_label = add_control(window, L"STATIC", L"—", 24, 98, 620, 43,
                                   ID_PATH, SS_LEFTNOWORDWRAP | SS_PATHELLIPSIS, g_body_font);
        g_state_label = add_control(window, L"STATIC", L"正在检查快捷方式…", 24, 148, 620, 29,
                                    ID_STATE, 0, g_body_font);
        g_process_label = add_control(window, L"STATIC",
            L"正在检查 Codex 进程…",
            24, 182, 620, 29, 2, 0, g_body_font);
        g_install_button = add_control(window, L"BUTTON", L"安装或更新入口", 24, 228, 178, 38,
                                       ID_INSTALL, BS_PUSHBUTTON, g_body_font);
        g_restore_button = add_control(window, L"BUTTON", L"还原原入口", 221, 228, 150, 38,
                                       ID_RESTORE, BS_PUSHBUTTON, g_body_font);
        g_launch_button = add_control(window, L"BUTTON", L"启动 Codex", 390, 228, 150, 38,
                                      ID_LAUNCH, BS_DEFPUSHBUTTON, g_body_font);
        refresh_status();
        SetTimer(window, PROCESS_TIMER, 1000, NULL);
        return 0;
    case WM_TIMER:
        if (wparam == PROCESS_TIMER) {
            poll_compatibility();
            refresh_process_state();
        }
        return 0;
    case WM_ACTIVATEAPP:
        if (wparam && g_restore_button) {
            if (g_compatibility == NPL_IO_ERROR || g_compatibility == NPL_PREREQUISITE)
                g_compatibility = -1;
            refresh_package_state();
            refresh_process_state();
        }
        break;
    case WM_COMMAND: {
        int id = LOWORD(wparam);
        if (id == ID_INSTALL) {
            int result = run_script(L"-Install");
            if (result == NPL_INSTALLED) {
                MessageBoxW(window, L"扫描和入口接管已完成。关闭已有 Codex 后，从受管快捷方式启动即可接入预测。",
                            L"NextPromptLab", MB_OK | MB_ICONINFORMATION);
                recommend_entrances(window);
            } else
                MessageBoxW(window, error_text(result), L"NextPromptLab", MB_OK | MB_ICONWARNING);
            refresh_status();
            return 0;
        }
        if (id == ID_RESTORE) {
            refresh_process_state();
            if (g_codex_running != 0 || (g_shortcut_state != NPL_INSTALLED && g_shortcut_state != NPL_PENDING)) return 0;
            int result = run_script(L"-Restore");
            if (result == NPL_INSTALLED)
                MessageBoxW(window, L"原始 ChatGPT 快捷方式已经恢复。", L"NextPromptLab",
                            MB_OK | MB_ICONINFORMATION);
            else
                MessageBoxW(window, error_text(result), L"NextPromptLab", MB_OK | MB_ICONWARNING);
            refresh_status();
            return 0;
        }
        if (id == ID_LAUNCH) {
            if (!spawn_launcher())
                MessageBoxW(window, L"无法启动 NextPromptLab 入口。", L"NextPromptLab",
                            MB_OK | MB_ICONWARNING);
            return 0;
        }
        break;
    }
    case WM_CTLCOLORSTATIC:
        SetBkMode((HDC)wparam, TRANSPARENT);
        return (LRESULT)GetStockObject(WHITE_BRUSH);
    case WM_DESTROY:
        KillTimer(window, PROCESS_TIMER);
        if (g_compatibility_job) {
            CloseHandle(g_compatibility_job);
            g_compatibility_job = NULL;
        }
        if (g_compatibility_process) {
            CloseHandle(g_compatibility_process);
            g_compatibility_process = NULL;
        }
        if (g_title_font) DeleteObject(g_title_font);
        if (g_body_font) DeleteObject(g_body_font);
        PostQuitMessage(0);
        return 0;
    default:
        break;
    }
    return DefWindowProcW(window, message, wparam, lparam);
}

static int run_window(HINSTANCE instance) {
    SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_SYSTEM_AWARE);
    INITCOMMONCONTROLSEX controls = { sizeof controls, ICC_STANDARD_CLASSES };
    InitCommonControlsEx(&controls);
    WNDCLASSW window_class;
    ZeroMemory(&window_class, sizeof window_class);
    window_class.hInstance = instance;
    window_class.lpfnWndProc = window_proc;
    window_class.hCursor = LoadCursorW(NULL, IDC_ARROW);
    window_class.hbrBackground = (HBRUSH)GetStockObject(WHITE_BRUSH);
    window_class.lpszClassName = L"NextPromptLabManagerWindow";
    if (!RegisterClassW(&window_class)) return NPL_IO_ERROR;
    DWORD style = WS_OVERLAPPED | WS_CAPTION | WS_SYSMENU | WS_MINIMIZEBOX;
    RECT bounds = { 0, 0, unit(672), unit(294) };
    AdjustWindowRect(&bounds, style, FALSE);
    HWND window = CreateWindowW(window_class.lpszClassName, L"NextPromptLab 0.9.2", style,
        CW_USEDEFAULT, CW_USEDEFAULT, bounds.right - bounds.left, bounds.bottom - bounds.top,
        NULL, NULL, instance, NULL);
    if (!window) return NPL_IO_ERROR;
    ShowWindow(window, SW_SHOWNORMAL);
    UpdateWindow(window);
    MSG message;
    while (GetMessageW(&message, NULL, 0, 0) > 0) {
        TranslateMessage(&message);
        DispatchMessageW(&message);
    }
    return (int)message.wParam;
}

int WINAPI wWinMain(HINSTANCE instance, HINSTANCE previous, LPWSTR command_line, int show) {
    (void)previous;
    (void)command_line;
    (void)show;
    if (!initialize_paths()) return NPL_IO_ERROR;
    int argument_count = 0;
    LPWSTR *arguments = CommandLineToArgvW(GetCommandLineW(), &argument_count);
    if (!arguments) return NPL_IO_ERROR;
    int result = NPL_INVALID;
    if (argument_count == 1) {
        LocalFree(arguments);
        return run_window(instance);
    }
    if (argument_count == 2) {
        if (!wcscmp(arguments[1], L"--install")) result = run_script(L"-Install");
        else if (!wcscmp(arguments[1], L"--restore")) result = run_script(L"-Restore");
        else if (!wcscmp(arguments[1], L"--check")) result = run_script(L"-Status");
        else if (!wcscmp(arguments[1], L"--launch-codex")) result = launch_codex();
        else if (!wcscmp(arguments[1], L"--detect")) {
            package_info package;
            result = detect_codex(&package) ? NPL_INSTALLED : NPL_NO_APP;
        }
    }
    LocalFree(arguments);
    return result;
}
