#include <mach-o/dyld.h>
#include <limits.h>
#include <stdio.h>
#include <string.h>
#include <unistd.h>

int main(void) {
  char executable[PATH_MAX];
  uint32_t size = sizeof(executable);
  if (_NSGetExecutablePath(executable, &size) != 0) {
    fputs("Cannot locate ContentWorkbench executable.\n", stderr);
    return 1;
  }

  char *last_slash = strrchr(executable, '/');
  if (last_slash == NULL) {
    fputs("Invalid ContentWorkbench executable path.\n", stderr);
    return 1;
  }
  last_slash[1] = '\0';

  char script[PATH_MAX];
  if (snprintf(script, sizeof(script), "%sContentWorkbench.sh", executable) >= (int)sizeof(script)) {
    fputs("ContentWorkbench path is too long.\n", stderr);
    return 1;
  }

  execl("/bin/zsh", "zsh", script, (char *)NULL);
  perror("Cannot start ContentWorkbench");
  return 1;
}
