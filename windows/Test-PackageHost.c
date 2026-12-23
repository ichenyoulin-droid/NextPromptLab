// Exercise the production package bridge without launching PowerShell or Codex.
#ifndef UNICODE
#define UNICODE
#endif
#define _UNICODE
#define WIN32_LEAN_AND_MEAN
#define _WIN32_WINNT 0x0A00
#include <windows.h>
#include <shellapi.h>
#include <stdio.h>
#include <stdlib.h>
#include <wchar.h>

static const wchar_t fixture_self[] = L"D:\\fixture with spaces\\A&B\\NextPromptLabHost.exe";
static const wchar_t fixture_directory[] = L"D:\\fixture with spaces\\A&B";
static const wchar_t fixture_script[] = L"D:\\fixture with spaces\\A&B\\windows\\NextPromptLab.ps1";
static const wchar_t fixture_system[] = L"C:\\Windows\\System32";
static const wchar_t fixture_powershell[] = L"C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe";
static unsigned int create_calls, thread_closes, process_closes, expected_port;
static int path_fault, create_failure, exit_failure;
static DWORD fixture_wait, fixture_exit;

static void require(int value, const char *label) {
    if (!value) { fprintf(stderr, "FAIL: %s\n", label); exit(1); }
}

static DWORD WINAPI fixture_module(HMODULE module, LPWSTR path, DWORD capacity) {
    (void)module;
    if (path_fault == 1) return capacity;
    require(wcslen(fixture_self) < capacity, "module path fits fixture");
    wcscpy(path, fixture_self);
    return (DWORD)wcslen(path);
}

static UINT WINAPI fixture_system_directory(LPWSTR path, UINT capacity) {
    if (path_fault == 2) return capacity;
    require(wcslen(fixture_system) < capacity, "system path fits fixture");
    wcscpy(path, fixture_system);
    return (UINT)wcslen(path);
}

static DWORD WINAPI fixture_attributes(LPCWSTR path) {
    require(!wcscmp(path, fixture_script) || !wcscmp(path, fixture_powershell), "only fixed helper files inspected");
    if (path_fault == 3 && !wcscmp(path, fixture_script)) return INVALID_FILE_ATTRIBUTES;
    if (path_fault == 4 && !wcscmp(path, fixture_powershell)) return INVALID_FILE_ATTRIBUTES;
    if (path_fault == 5) return FILE_ATTRIBUTE_REPARSE_POINT;
    return FILE_ATTRIBUTE_ARCHIVE;
}

static BOOL WINAPI fixture_create(LPCWSTR application, LPWSTR command,
    LPSECURITY_ATTRIBUTES process_attributes, LPSECURITY_ATTRIBUTES thread_attributes,
    BOOL inherit, DWORD flags, LPVOID environment, LPCWSTR directory,
    LPSTARTUPINFOW startup, LPPROCESS_INFORMATION process) {
    ++create_calls;
    require(!wcscmp(application, fixture_powershell), "explicit system PowerShell executable");
    require(!process_attributes && !thread_attributes && !inherit && !environment, "no inherited handles or custom environment");
    require(flags == (CREATE_NO_WINDOW | CREATE_UNICODE_ENVIRONMENT), "helper starts without a console");
    require(startup->cb == sizeof *startup && startup->dwFlags == STARTF_USESHOWWINDOW
        && startup->wShowWindow == SW_HIDE, "hidden startup window");
    require(!wcscmp(directory, fixture_directory), "working directory stays at product root");
    int count = 0;
    wchar_t **args = CommandLineToArgvW(command, &count);
    require(args && count == 10, "complete fixed PowerShell argument list");
    require(!wcscmp(args[0], fixture_powershell) && !wcscmp(args[1], L"-WindowStyle")
        && !wcscmp(args[2], L"Hidden") && !wcscmp(args[3], L"-ExecutionPolicy")
        && !wcscmp(args[4], L"Bypass") && !wcscmp(args[5], L"-File")
        && !wcscmp(args[6], fixture_script) && !wcscmp(args[7], L"-DirectPackageLaunch")
        && !wcscmp(args[8], L"-Port"), "script path with spaces and ampersand stays one literal argument");
    // CommandLineToArgvW includes no shell or second application to hide.
    require(!wcsstr(command, L"-NoProfile") && !wcsstr(command, L"ChatGPT.exe"), "profile remains enabled; Codex GUI is not hidden");
    wchar_t port_text[12];
    swprintf(port_text, 12, L"%u", expected_port);
    require(!wcscmp(args[9], port_text), "validated port is serialized as decimal");
    LocalFree(args);
    if (create_failure) return FALSE;
    process->hProcess = (HANDLE)(INT_PTR)0x1234;
    process->hThread = (HANDLE)(INT_PTR)0x5678;
    return TRUE;
}

static DWORD WINAPI fixture_wait_for(HANDLE process, DWORD timeout) {
    require(process == (HANDLE)(INT_PTR)0x1234 && timeout == INFINITE, "wait for launched helper lifetime");
    return fixture_wait;
}

static BOOL WINAPI fixture_get_exit(HANDLE process, LPDWORD code) {
    require(process == (HANDLE)(INT_PTR)0x1234, "read only owned process exit code");
    if (exit_failure) return FALSE;
    *code = fixture_exit;
    return TRUE;
}

static BOOL WINAPI fixture_close(HANDLE handle) {
    if (handle == (HANDLE)(INT_PTR)0x1234) ++process_closes;
    else if (handle == (HANDLE)(INT_PTR)0x5678) ++thread_closes;
    else require(0, "only owned process handles closed");
    return TRUE;
}

#define GetModuleFileNameW fixture_module
#define GetSystemDirectoryW fixture_system_directory
#define GetFileAttributesW fixture_attributes
#define CreateProcessW fixture_create
#define WaitForSingleObject fixture_wait_for
#define GetExitCodeProcess fixture_get_exit
#define CloseHandle fixture_close
#define wWinMain unused_product_entry
#include "NextPromptLabHost.c"
#undef wWinMain
#undef CloseHandle
#undef GetExitCodeProcess
#undef WaitForSingleObject
#undef CreateProcessW
#undef GetFileAttributesW
#undef GetSystemDirectoryW
#undef GetModuleFileNameW

static void reset(void) {
    create_calls = thread_closes = process_closes = 0;
    path_fault = create_failure = exit_failure = 0;
    fixture_wait = WAIT_OBJECT_0;
    fixture_exit = 0;
    expected_port = 65023;
}

static int invoke(const wchar_t *port) {
    wchar_t *args[] = {L"NextPromptLabHost.exe", L"--package-bootstrap", (wchar_t *)port};
    return host_arguments(3, args);
}

static void check_pe_subsystem(const wchar_t *path) {
    FILE *file = _wfopen(path, L"rb");
    require(file != NULL, "built host is readable");
    IMAGE_DOS_HEADER dos;
    IMAGE_NT_HEADERS64 nt;
    require(fread(&dos, sizeof dos, 1, file) == 1 && dos.e_magic == IMAGE_DOS_SIGNATURE
        && dos.e_lfanew > 0 && dos.e_lfanew < 1024 * 1024, "built host DOS header");
    require(!fseek(file, dos.e_lfanew, SEEK_SET) && fread(&nt, sizeof nt, 1, file) == 1
        && nt.Signature == IMAGE_NT_SIGNATURE && nt.OptionalHeader.Magic == IMAGE_NT_OPTIONAL_HDR64_MAGIC,
        "built host PE header");
    require(nt.OptionalHeader.Subsystem == IMAGE_SUBSYSTEM_WINDOWS_GUI, "package entry uses GUI subsystem, not console");
    fclose(file);
}

int wmain(int argc, wchar_t **argv) {
    require(argc == 2, "built host path argument");
    check_pe_subsystem(argv[1]);
    const wchar_t *invalid[] = {L"", L"0", L"65536", L"99999999999999", L"-1", L"+1", L" 1", L"1 ", L"1.5", L"1e3", L"1&whoami", L"1\""};
    for (size_t i = 0; i < sizeof invalid / sizeof invalid[0]; ++i) {
        reset();
        require(invoke(invalid[i]) == HOST_INVALID && !create_calls, "invalid port never creates process");
    }
    wchar_t *wrong[] = {L"host", L"--launch-codex", L"65023", L"extra"};
    require(host_arguments(1, wrong) == HOST_INVALID && host_arguments(3, wrong) == HOST_INVALID
        && host_arguments(4, wrong) == HOST_INVALID, "only exact package command accepted");
    const wchar_t *valid[] = {L"1", L"65023", L"65535", L"00001"};
    const unsigned int ports[] = {1, 65023, 65535, 1};
    for (size_t i = 0; i < sizeof valid / sizeof valid[0]; ++i) {
        reset(); expected_port = ports[i]; fixture_exit = 23;
        require(invoke(valid[i]) == 23 && create_calls == 1 && process_closes == 1 && thread_closes == 1,
            "valid port creates one hidden helper and propagates exit code");
    }
    for (int fault = 1; fault <= 5; ++fault) {
        reset(); path_fault = fault;
        require(invoke(L"65023") == HOST_IO_ERROR && !create_calls, "invalid or truncated fixed path blocks launch");
    }
    reset(); create_failure = 1;
    require(invoke(L"65023") == HOST_IO_ERROR && !process_closes && !thread_closes, "creation failure has no owned handles");
    reset(); fixture_wait = WAIT_FAILED;
    require(invoke(L"65023") == HOST_IO_ERROR && process_closes == 1 && thread_closes == 1, "wait failure closes both handles");
    reset(); exit_failure = 1;
    require(invoke(L"65023") == HOST_IO_ERROR && process_closes == 1 && thread_closes == 1, "exit-query failure closes both handles");
    reset(); fixture_exit = 0xc0000022u;
    require((DWORD)invoke(L"65023") == fixture_exit, "full Windows exit status preserved");
    puts("PASS: GUI package host, strict ports, literal paths, CREATE_NO_WINDOW, SW_HIDE, profile preservation, exit status and handle cleanup verified; no Codex launch");
    return 0;
}
