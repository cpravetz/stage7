function runContinuousMonitoring(monitor, intervalMinutes = 60) {
  console.log(`⏰ Starting continuous monitoring (every ${intervalMinutes} minutes)`);
  
  monitor.runComplianceScan();
  monitor.generateComplianceDashboard();
  monitor.generateConformanceReport();
  
  console.log('\n🎯 Monitoring complete. Reports generated.');
  console.log('   To run continuous monitoring, set up a cron job or scheduled task:');
  console.log('   node policy-monitoring.js --interval 60');
}

module.exports = { runContinuousMonitoring };
