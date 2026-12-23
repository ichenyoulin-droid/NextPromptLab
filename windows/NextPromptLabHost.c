// GUI-subsystem package bridge: create the PowerShell helper without a console.
#ifndef UNICODE
#define UNICODE
#endif
#define _UNICODE
#define WIN32_LEAN_AND_MEAN
#define _WIN32_WINNT 0x0A00
#include <windows.h>
#include <shellapi.h>
#include <stdio.h>
#include <wchar.h>

#define HOST_PATH_CAP 32768
#define HOST_COMMAND_CAP 32768
#define HOST_IO_ERROR 15
#define HOST_INVALID 64

static int host_regular_file(const wchar_t *path) {
    DWORD attributes = GetFileAttributesW(path);
    return attributes != INVALID_FILE_ATTRIBUTES
        && !(attributes & (FILE_ATTRIBUTE_DIRECTORY | FILE_ATTRIBUTE_REPARSE_POINT));
}

static int host_parse_port(const wchar_t *text, unsigned int *port) {
    unsigned int value = 0;
    size_t length = 0;
    if (!text || !*text) return 0;
    for (const wchar_t *cursor = text; *cursor; ++cursor) {
        if (++length > 5 || *cursor < L'0' || *cursor > L'9') return 0;
        value = value * 10 + (unsigned int)(*cursor - L'0');
    }
    if (!value || value > 65535) return 0;
    *port = value;
    return 1;
}

static int host_launch(unsigned int port) {
    wchar_t directory[HOST_PATH_CAP];
    wchar_t script[HOST_PATH_CAP];
    wchar_t powershell[HOST_PATH_CAP];
    wchar_t system_directory[HOST_PATH_CAP];
    wchar_t command[HOST_COMMAND_CAP];
    DWORD length = GetModuleFileNameW(NULL, directory, HOST_PATH_CAP);
    if (!length || length >= HOST_PATH_CAP || wcschr(directory, L'"')) return HOST_IO_ERROR;
    wchar_t *separator = wcsrchr(directory, L'\\');
    if (!separator) return HOST_IO_ERROR;
    *separator = 0;
    int count = swprintf(script, HOST_PATH_CAP, L"%ls\\windows\\NextPromptLab.ps1", directory);
    if (count < 0 || count >= HOST_PATH_CAP || !host_regular_file(script)) return HOST_IO_ERROR;
    UINT system_length = GetSystemDirectoryW(system_directory, HOST_PATH_CAP);
    if (!system_length || system_length >= HOST_PATH_CAP || wcschr(system_directory, L'"'))
        return HOST_IO_ERROR;
    count = swprintf(powershell, HOST_PATH_CAP,
        L"%ls\\WindowsPowerShell\\v1.0\\powershell.exe", system_directory);
    if (count < 0 || count >= HOST_PATH_CAP || !host_regular_file(powershell)) return HOST_IO_ERROR;

    // Both quoted arguments are fixed file paths, not shell commands. Their
    // final components cannot end in a backslash; embedded quotes are rejected.
    count = swprintf(command, HOST_COMMAND_CAP,
        L"\"%ls\" -WindowStyle Hidden -ExecutionPolicy Bypass -File \"%ls\" -DirectPackageLaunch -Port %u",
        powershell, script, port);
    if (count < 0 || count >= HOST_COMMAND_CAP) return HOST_IO_ERROR;
    STARTUPINFOW startup;
    PROCESS_INFORMATION process;
    ZeroMemory(&startup, sizeof startup);
    ZeroMemory(&process, sizeof process);
    startup.cb = sizeof startup;
    startup.dwFlags = STARTF_USESHOWWINDOW;
    startup.wShowWindow = SW_HIDE;
    if (!CreateProcessW(powershell, command, NULL, NULL, FALSE,
        CREATE_NO_WINDOW | CREATE_UNICODE_ENVIRONMENT, NULL, directory, &startup, &process))
        return HOST_IO_ERROR;
    DWORD exit_code = HOST_IO_ERROR;
    if (WaitForSingleObject(process.hProcess, INFINITE) != WAIT_OBJECT_0
        || !GetExitCodeProcess(process.hProcess, &exit_code)) exit_code = HOST_IO_ERROR;
    CloseHandle(process.hThread);
    CloseHandle(process.hProcess);
    return (int)exit_code;
}

static int host_arguments(int count, wchar_t **arguments) {
    unsigned int port;
    if (count != 3 || wcscmp(arguments[1], L"--package-bootstrap")
        || !host_parse_port(arguments[2], &port)) return HOST_INVALID;
    return host_launch(port);
}

int WINAPI wWinMain(HINSTANCE instance, HINSTANCE previous, LPWSTR command_line, int show) {
    (void)instance;
    (void)previous;
    (void)command_line;
    (void)show;
    int count = 0;
    wchar_t **arguments = CommandLineToArgvW(GetCommandLineW(), &count);
    if (!arguments) return HOST_IO_ERROR;
    int result = host_arguments(count, arguments);
    LocalFree(arguments);
    return result;
}
