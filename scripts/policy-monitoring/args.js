const fs = require('fs');
const path = require('path');

function showHelp() {
  console.log('MCS Policy Monitoring System');
  console.log('Usage:');
  console.log('  node policy-monitoring.js scan          - Run compliance scan');
  console.log('  node policy-monitoring.js dashboard      - Generate compliance dashboard');
  console.log('  node policy-monitoring.js conformance    - Generate conformance report');
  console.log('  node policy-monitoring.js monitor        - Run continuous monitoring');
  console.log('  node policy-monitoring.js --help        - Show this help');
}

function parseArgs(argv) {
  const args = argv.slice(2);
  const command = args[0];
  
  if (command === '--help' || !command) {
    showHelp();
    process.exit(0);
  }
  
  return { command, args: args.slice(1) };
}

function dispatchCommand(monitor, { command, args }) {
  switch (command) {
    case 'scan':
      return monitor.runComplianceScan();
    case 'dashboard':
      return monitor.generateComplianceDashboard();
    case 'conformance':
      return monitor.generateConformanceReport();
    case 'monitor': {
      const interval = args[0] ? parseInt(args[0]) : 60;
      return monitor.runContinuousMonitoring(interval);
    }
    default:
      console.log(`Unknown command: ${command}`);
      process.exit(1);
  }
}

module.exports = { showHelp, parseArgs, dispatchCommand };
