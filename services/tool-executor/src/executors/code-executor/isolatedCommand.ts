import fs from 'fs';
import path from 'path';

export function isolatedCommand(
  executable: string,
  args: string[],
  sandboxDir: string,
): { command: string; args: string[]; env: NodeJS.ProcessEnv } {
  const bwrapPath = '/usr/bin/bwrap';
  const prlimitPath = '/usr/bin/prlimit';
  if (process.platform !== 'linux' || !fs.existsSync(bwrapPath) || !fs.existsSync(prlimitPath)) {
    throw new Error('Isolated plugin testing requires Linux bubblewrap and prlimit; refusing to run without network and resource isolation.');
  }
  if (!fs.existsSync('/usr')) {
    throw new Error('Isolated plugin test runtime mounts are unavailable.');
  }

  const executablePath = path.isAbsolute(executable)
    ? executable
    : (process.env.PATH || '').split(path.delimiter)
      .map((directory) => path.join(directory, executable))
      .find((candidate) => fs.existsSync(candidate));
  if (!executablePath || !fs.existsSync(executablePath)) {
    throw new Error(`Isolated plugin test runtime '${executable}' is unavailable.`);
  }
  const runtimePath = fs.realpathSync(executablePath);
  const isPythonRuntime = /python/i.test(path.basename(runtimePath));
  const runtimeArgs = args.map((arg) => arg.startsWith(`${sandboxDir}${path.sep}`)
    ? path.posix.join('/work', path.relative(sandboxDir, arg).split(path.sep).join(path.posix.sep))
    : arg);
  // Without a mount at /bin, working-directory-relative lookups through PATH
  // still work because the interpreter is invoked by its resolved absolute
  // path; but dynamic loaders that hard-code /bin (some shebangs) need it. Mount
  // /usr and /lib where present, and recreate /bin as a symlink to /usr/bin so
  // the image layout survives regardless of whether /bin is a real directory or
  // a symlink (Alpine keeps it a symlink; Debian does not).
  const libraryMounts = ['/lib', '/lib64'].flatMap((directory) =>
    fs.existsSync(directory) ? ['--ro-bind', directory, directory] : [],
  );
  // The loader cache is optional: Alpine has none, and hardcoding a nonexistent
  // source path made bwrap abort before the sandboxed process ever started.
  const loaderCacheMount = fs.existsSync('/etc/ld.so.cache')
    ? ['--ro-bind', '/etc/ld.so.cache', '/etc/ld.so.cache']
    : [];
  const binMount = fs.existsSync('/bin') && fs.lstatSync('/bin').isSymbolicLink()
    ? ['--symlink', '/usr/bin', '/bin']
    : ['--ro-bind', '/bin', '/bin'];
  const bubblewrapArgs = [
    '--unshare-net',
    '--unshare-pid',
    '--die-with-parent',
    '--new-session',
    '--ro-bind', '/usr', '/usr',
    ...libraryMounts,
    ...binMount,
    '--dev', '/dev',
    '--proc', '/proc',
    '--dir', '/etc',
    ...loaderCacheMount,
    '--tmpfs', '/tmp',
    '--dir', '/runtime',
    '--ro-bind', runtimePath, '/runtime/plugin-runtime',
    '--bind', sandboxDir, '/work',
    '--chdir', '/work',
    '--clearenv',
    '--setenv', 'PATH', '/usr/bin:/bin:/usr/local/bin:/runtime',
    '--setenv', 'HOME', '/tmp',
    '--setenv', 'NODE_ENV', 'test',
    '--setenv', 'PYTHONNOUSERSITE', '1',
    '--setenv', 'PYTHONDONTWRITEBYTECODE', '1',
    '--',
    prlimitPath,
    '--cpu=8',
    '--fsize=10485760',
    '--nofile=64',
    ...(isPythonRuntime ? ['--as=536870912'] : ['--data=536870912']),
    '--',
    '/runtime/plugin-runtime',
    ...(isPythonRuntime ? [] : ['--max-old-space-size=256']),
    ...runtimeArgs,
  ];
  return {
    command: bwrapPath,
    args: bubblewrapArgs,
    env: { PATH: '/usr/bin:/bin', LANG: 'C.UTF-8' },
  };
}
