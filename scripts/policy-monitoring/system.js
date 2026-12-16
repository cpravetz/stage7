function getSystemInfo() {
  try {
    return {
      timestamp: new Date().toISOString(),
      nodeVersion: process.version,
      platform: process.platform,
      arch: process.arch,
      memoryUsage: process.memoryUsage(),
      cwd: process.cwd()
    };
  } catch (error) {
    return {
      timestamp: new Date().toISOString(),
      error: 'Could not collect system information'
    };
  }
}

module.exports = { getSystemInfo };
