// Exercise the production window procedure against deterministic process
// snapshots. All controls are real Win32 controls in a hidden test window;
// PowerShell process creation is replaced so no user shortcut is touched.
#ifndef UNICODE
#define UNICODE
#endif
#define _UNICODE
#define WIN32_LEAN_AND_MEAN
#define _WIN32_WINNT 0x0A00
#include <windows.h>
#include <tlhelp32.h>
#include <stdio.h>
#include <stdlib.h>
#include <wchar.h>

static const wchar_t *fixture_processes[4];
static size_t fixture_count;
static size_t fixture_index;
static int fixture_error;
static unsigned int status_calls;
static unsigned int restore_calls;
static unsigned int dialog_calls;
static unsigned int desktop_calls;
static unsigned int pin_calls;
static unsigned int recommendation_calls;
static unsigned int original_calls;
static int fixture_launch_result;
static DWORD fixture_result;
static int fixture_choice = IDNO;
static HANDLE fixture_compatibility_process;
static DWORD fixture_compatibility_result = STILL_ACTIVE;
static unsigned int compatibility_calls;
static int fixture_create_failure;
static HANDLE fixture_job;
static unsigned int closed_jobs;

static void require(int condition, const char *label) {
    if (!condition) {
        fprintf(stderr, "FAIL: %s\n", label);
        exit(1);
    }
}

static HANDLE WINAPI fixture_snapshot(DWORD flags, DWORD pid) {
    require(flags == TH32CS_SNAPPROCESS && pid == 0, "desktop process enumeration");
    if (fixture_error == 1) return INVALID_HANDLE_VALUE;
    return CreateEventW(NULL, TRUE, TRUE, NULL);
}

static BOOL fixture_entry(LPPROCESSENTRY32W entry) {
    require(entry->dwSize == sizeof *entry, "process entry size");
    if (fixture_error == 2 || (fixture_error == 3 && fixture_index > 0)) {
        SetLastError(ERROR_ACCESS_DENIED);
        return FALSE;
    }
    if (fixture_index >= fixture_count) {
        SetLastError(ERROR_NO_MORE_FILES);
        return FALSE;
    }
    wcscpy(entry->szExeFile, fixture_processes[fixture_index]);
    return TRUE;
}

static BOOL WINAPI fixture_first(HANDLE snapshot, LPPROCESSENTRY32W entry) {
    (void)snapshot;
    fixture_index = 0;
    return fixture_entry(entry);
}

static BOOL WINAPI fixture_next(HANDLE snapshot, LPPROCESSENTRY32W entry) {
    (void)snapshot;
    ++fixture_index;
    return fixture_entry(entry);
}

static BOOL WINAPI fixture_create_process(LPCWSTR application, LPWSTR command,
    LPSECURITY_ATTRIBUTES process_attributes, LPSECURITY_ATTRIBUTES thread_attributes,
    BOOL inherit, DWORD flags, LPVOID environment, LPCWSTR directory,
    LPSTARTUPINFOW startup, LPPROCESS_INFORMATION process) {
    (void)application;
    (void)process_attributes;
    (void)thread_attributes;
    (void)inherit;
    (void)flags;
    (void)environment;
    (void)directory;
    (void)startup;
    fixture_result = 0;
    int compatibility = wcsstr(command, L"-Compatibility") != NULL;
    if (compatibility) {
        require((flags & CREATE_SUSPENDED) != 0, "check is suspended until assigned to its job");
        if (fixture_create_failure) return FALSE;
    }
    if (compatibility) ++compatibility_calls;
    else if (wcsstr(command, L"-EntranceStatus")) { fixture_result = 35; ++recommendation_calls; }
    else if (wcsstr(command, L"-CreateDesktop")) ++desktop_calls;
    else if (wcsstr(command, L"-OpenPinEntry")) ++pin_calls;
    else if (wcsstr(command, L"-LaunchOriginal")) ++original_calls;
    else if (wcsstr(command, L"-Launch")) fixture_result = fixture_launch_result;
    else if (wcsstr(command, L"-Install")) { }
    else if (wcsstr(command, L"-Restore")) ++restore_calls;
    else if (wcsstr(command, L"-Status")) ++status_calls;
    else require(0, "unexpected manager command");
    ZeroMemory(process, sizeof *process);
    process->hProcess = CreateEventW(NULL, TRUE, TRUE, NULL);
    process->hThread = CreateEventW(NULL, TRUE, TRUE, NULL);
    if (compatibility) fixture_compatibility_process = process->hProcess;
    return process->hProcess && process->hThread;
}

static BOOL WINAPI fixture_exit_code(HANDLE process, LPDWORD code) {
    *code = process == fixture_compatibility_process ? fixture_compatibility_result : fixture_result;
    return TRUE;
}

static BOOL WINAPI fixture_close_handle(HANDLE handle) {
    if (handle == fixture_compatibility_process) fixture_compatibility_process = NULL;
    if (handle == fixture_job) { fixture_job = NULL; ++closed_jobs; }
    return CloseHandle(handle);
}

static HANDLE WINAPI fixture_create_job(LPSECURITY_ATTRIBUTES security, LPCWSTR name) {
    (void)security; (void)name;
    require(fixture_job == NULL, "one compatibility job at a time");
    fixture_job = CreateEventW(NULL, TRUE, TRUE, NULL);
    return fixture_job;
}
static BOOL WINAPI fixture_job_info(HANDLE job, JOBOBJECTINFOCLASS type, LPVOID data, DWORD size) {
    require(job == fixture_job && type == JobObjectExtendedLimitInformation
        && size == sizeof(JOBOBJECT_EXTENDED_LIMIT_INFORMATION), "job limits assigned");
    require(((JOBOBJECT_EXTENDED_LIMIT_INFORMATION *)data)->BasicLimitInformation.LimitFlags
        == JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE, "closing manager or timeout ends the whole check process tree");
    return TRUE;
}
static BOOL WINAPI fixture_assign_job(HANDLE job, HANDLE process) {
    require(job == fixture_job && process == fixture_compatibility_process, "only owned check process assigned");
    return TRUE;
}
static DWORD WINAPI fixture_resume(HANDLE thread) { (void)thread; return 1; }

static int WINAPI fixture_message_box(HWND window, LPCWSTR text, LPCWSTR caption, UINT type) {
    (void)window;
    (void)text;
    (void)caption;
    ++dialog_calls;
    if ((type & MB_TYPEMASK) == MB_YESNO) {
        require((type & MB_DEFMASK) == MB_DEFBUTTON2, "recommendations default to no");
        return fixture_choice;
    }
    return IDOK;
}

#define CreateToolhelp32Snapshot fixture_snapshot
#define Process32FirstW fixture_first
#define Process32NextW fixture_next
#define CreateProcessW fixture_create_process
#define GetExitCodeProcess fixture_exit_code
#define CloseHandle fixture_close_handle
#define CreateJobObjectW fixture_create_job
#define SetInformationJobObject fixture_job_info
#define AssignProcessToJobObject fixture_assign_job
#define ResumeThread fixture_resume
#define MessageBoxW fixture_message_box
#define wWinMain unused_product_entry
#include "NextPromptLab.c"
#undef wWinMain
#undef MessageBoxW
#undef GetExitCodeProcess
#undef CloseHandle
#undef CreateJobObjectW
#undef SetInformationJobObject
#undef AssignProcessToJobObject
#undef ResumeThread
#undef CreateProcessW
#undef Process32NextW
#undef Process32FirstW
#undef CreateToolhelp32Snapshot

static void assert_note(const wchar_t *expected, const char *label) {
    wchar_t note[256];
    GetWindowTextW(g_process_label, note, 256);
    require(wcsstr(note, expected) != NULL, label);
}

int wmain(int argc, wchar_t **argv) {
    require(argc == 2 && wcslen(argv[1]) < PATH_CAP, "product root argument");
    wcscpy(g_directory, argv[1]);
    require(regular_file(argv[1]) == 0, "product root is a directory");
    WNDCLASSW test_class = {0};
    test_class.hInstance = GetModuleHandleW(NULL);
    test_class.lpfnWndProc = window_proc;
    test_class.lpszClassName = L"NextPromptLabHiddenUiTest";
    require(RegisterClassW(&test_class) != 0, "register hidden window");

    fixture_processes[0] = L"explorer.exe";
    fixture_processes[1] = L"ChatGPT.exe";
    fixture_count = 2;
    HWND window = CreateWindowW(test_class.lpszClassName, L"NextPromptLab UI test",
        WS_OVERLAPPED, 0, 0, 672, 294, NULL, NULL, test_class.hInstance, NULL);
    require(window != NULL, "create hidden production controls");
    KillTimer(window, PROCESS_TIMER); // Dispatch timer events explicitly below.
    require(!IsWindowVisible(window), "test window stays hidden");
    require(status_calls == 1 && g_shortcut_state == NPL_INSTALLED, "startup status fixture");
    require(!IsWindowEnabled(g_restore_button), "startup blocks restore while Codex runs");
    assert_note(L"Codex 正在运行", "running explanation");
    require(compatibility_calls == 1 && g_compatibility_process != NULL, "compatibility starts asynchronously");
    require(!IsWindowEnabled(g_install_button), "pending compatibility does not enable installation");
    SendMessageW(window, WM_TIMER, PROCESS_TIMER, 0);
    require(g_compatibility_process != NULL, "active compatibility does not block or finish early");
    fixture_compatibility_result = NPL_INSTALLED;
    SendMessageW(window, WM_TIMER, PROCESS_TIMER, 0);
    require(IsWindowEnabled(g_install_button), "structural candidate accepted independently of version number");
    require(g_compatibility_process == NULL, "completed check handle closed");
    begin_compatibility_check();
    fixture_compatibility_result = NPL_UNSUPPORTED_VERSION;
    SendMessageW(window, WM_TIMER, PROCESS_TIMER, 0);
    require(!IsWindowEnabled(g_install_button), "failed structural check blocks installation");
    require(IsWindowEnabled(g_launch_button), "incompatible package retains original-launch choice");
    begin_compatibility_check();
    wcscpy(g_checked_version, L"0.0.0.0");
    fixture_compatibility_result = NPL_INSTALLED;
    SendMessageW(window, WM_TIMER, PROCESS_TIMER, 0);
    require(g_compatibility == -1 && g_compatibility_process != NULL, "stale version result discarded and rechecked");
    SendMessageW(window, WM_TIMER, PROCESS_TIMER, 0);
    require(g_compatibility == NPL_INSTALLED, "fresh compatibility result accepted");
    fixture_create_failure = 1;
    begin_compatibility_check();
    require(g_compatibility == NPL_IO_ERROR && !g_compatibility_job, "creation failure closes job and fails closed");
    fixture_create_failure = 0;
    fixture_compatibility_result = STILL_ACTIVE;
    SendMessageW(window, WM_ACTIVATEAPP, TRUE, 0);
    require(g_compatibility_process != NULL, "focus retries a corrected transient failure");
    g_check_started = GetTickCount64() - 30001;
    SendMessageW(window, WM_TIMER, PROCESS_TIMER, 0);
    require(g_compatibility == NPL_IO_ERROR && !g_compatibility_job && !g_compatibility_process, "deadline closes owned process tree");
    fixture_compatibility_result = NPL_INSTALLED;
    SendMessageW(window, WM_ACTIVATEAPP, TRUE, 0);
    SendMessageW(window, WM_TIMER, PROCESS_TIMER, 0);

    fixture_processes[1] = L"codex.exe";
    SendMessageW(window, WM_TIMER, PROCESS_TIMER, 0);
    require(IsWindowEnabled(g_restore_button), "desktop exit enables restore; CLI does not block");

    fixture_processes[1] = L"cHaTgPt.ExE";
    SendMessageW(window, WM_ACTIVATEAPP, TRUE, 0);
    require(!IsWindowEnabled(g_restore_button), "focus refresh detects mixed-case desktop process");
    require(status_calls == 1, "focus refresh does not rerun a blocking shortcut scan");

    fixture_count = 0;
    SendMessageW(window, WM_TIMER, PROCESS_TIMER, 0);
    require(IsWindowEnabled(g_restore_button), "empty process list permits restore");

    for (fixture_error = 1; fixture_error <= 3; ++fixture_error) {
        fixture_count = 1;
        fixture_processes[0] = L"explorer.exe";
        SendMessageW(window, WM_TIMER, PROCESS_TIMER, 0);
        require(!IsWindowEnabled(g_restore_button), "enumeration failure blocks restore");
        assert_note(L"检查失败", "enumeration failure explanation");
    }
    fixture_error = 0;
    fixture_count = 0;
    SendMessageW(window, WM_TIMER, PROCESS_TIMER, 0);
    require(IsWindowEnabled(g_restore_button), "enumeration recovery enables restore");

    // Codex starts after the last timer tick but before a queued click arrives.
    fixture_count = 1;
    fixture_processes[0] = L"ChatGPT.exe";
    SendMessageW(window, WM_COMMAND, MAKEWPARAM(ID_RESTORE, BN_CLICKED), (LPARAM)g_restore_button);
    require(!IsWindowEnabled(g_restore_button), "queued restore click refreshes process state");
    require(restore_calls == 0 && dialog_calls == 0, "stale click never invokes restore");

    fixture_count = 0;
    g_shortcut_state = NPL_PENDING;
    SendMessageW(window, WM_TIMER, PROCESS_TIMER, 0);
    require(IsWindowEnabled(g_restore_button), "interrupted operation permits recovery");
    const int noninstalled[] = { NPL_ORIGINAL, NPL_CONFLICT, NPL_IO_ERROR };
    for (size_t index = 0; index < sizeof noninstalled / sizeof noninstalled[0]; ++index) {
        g_shortcut_state = noninstalled[index];
        SendMessageW(window, WM_TIMER, PROCESS_TIMER, 0);
        require(!IsWindowEnabled(g_restore_button), "noninstalled state never enables restore");
    }
    require(wcsstr(error_text(NPL_PREREQUISITE), L"Node.js 24") != NULL, "dependency error is actionable");
    require(wcsstr(error_text(NPL_RUNNING), L"退出") != NULL, "backend running error is visible");
    require(wcsstr(error_text(NPL_UNSUPPORTED_VERSION), L"兼容性检查未通过") != NULL, "contract error is visible");
    SendMessageW(window, WM_COMMAND, MAKEWPARAM(ID_INSTALL, BN_CLICKED), (LPARAM)g_install_button);
    require(recommendation_calls == 1 && desktop_calls == 0 && pin_calls == 0, "declining recommendations creates no entries");
    fixture_choice = IDYES;
    SendMessageW(window, WM_COMMAND, MAKEWPARAM(ID_INSTALL, BN_CLICKED), (LPARAM)g_install_button);
    require(recommendation_calls == 2 && desktop_calls == 1 && pin_calls == 1, "accepted recommendations dispatch separate explicit actions");
    fixture_launch_result = NPL_UNSUPPORTED_VERSION;
    fixture_choice = IDNO;
    require(launch_codex() == NPL_UNSUPPORTED_VERSION && original_calls == 0, "unsupported launch decline starts no original app");
    fixture_choice = IDYES;
    require(launch_codex() == 0 && original_calls == 1, "unsupported launch offers original app only by explicit choice");
    fixture_launch_result = 0;
    require(launch_codex() == 0 && original_calls == 1, "supported launch never opens a second original app");
    fixture_compatibility_result = STILL_ACTIVE;
    begin_compatibility_check();
    unsigned int closed_before = closed_jobs;
    DestroyWindow(window);
    require(closed_jobs == closed_before + 1 && !g_compatibility_process && !g_compatibility_job, "closing manager ends pending check tree");
    puts("PASS: native UI process guards, opt-in entrances, asynchronous compatibility, stale-result rejection and original launch; no real shortcut operation");
    return 0;
}
