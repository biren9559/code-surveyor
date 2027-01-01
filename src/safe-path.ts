/**
 * Windows looks for a program in the working folder before the PATH, and git and Claude Code are
 * started inside the folder under review. Without this, a git.exe or claude.exe in it would run.
 * Other systems ignore the variable.
 */
process.env.NoDefaultCurrentDirectoryInExePath = '1';
