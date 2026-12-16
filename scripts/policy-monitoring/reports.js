const fs = require('fs');
const path = require('path');
const { getSystemInfo } = require('./system');

function saveDetailedReport(monitor) {
  const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
  const reportFile = path.join(monitor.reportsDir, `compliance-report-${timestamp}.json`);
  
  const detailedReport = {
    timestamp: monitor.currentReport.timestamp,
    complianceScore: monitor.currentReport.score,
    maxScore: monitor.currentReport.maxScore,
    percentage: monitor.currentReport.percentage,
    level: monitor.currentReport.level,
    violations: monitor.currentReport.violations,
    systemInfo: getSystemInfo()
  };
  
  fs.writeFileSync(reportFile, JSON.stringify(detailedReport, null, 2));
  console.log(`📄 Saved detailed report: ${reportFile}`);
}

function updateComplianceHistory(monitor) {
  let history = [];
  
  if (fs.existsSync(monitor.historyFile)) {
    try {
      const historyContent = fs.readFileSync(monitor.historyFile, 'utf8');
      history = JSON.parse(historyContent);
    } catch (error) {
      console.error('Error loading compliance history:', error.message);
    }
  }
  
  const historyEntry = {
    timestamp: monitor.currentReport.timestamp,
    score: monitor.currentReport.score,
    percentage: monitor.currentReport.percentage,
    level: monitor.currentReport.level,
    criticalViolations: monitor.currentReport.violations.filter(v => v.severity === 'critical').length,
    highViolations: monitor.currentReport.violations.filter(v => v.severity === 'high').length,
    mediumViolations: monitor.currentReport.violations.filter(v => v.severity === 'medium').length,
    lowViolations: monitor.currentReport.violations.filter(v => v.severity === 'low').length
  };
  
  history.push(historyEntry);
  
  if (history.length > 30) {
    history = history.slice(-30);
  }
  
  fs.writeFileSync(monitor.historyFile, JSON.stringify(history, null, 2));
  console.log(`📊 Updated compliance history with ${history.length} entries`);
  
  return history;
}

function calculateTrend(history) {
  if (history.length < 2) return 0;
  
  const current = history[history.length - 1].percentage;
  const previous = history[history.length - 2].percentage;
  
  return current - previous;
}

function calculateAverage(history) {
  const total = history.reduce((sum, entry) => sum + entry.percentage, 0);
  return total / history.length;
}

function generateTrendAnalysis(history) {
  if (history.length < 2) return;
  
  console.log('\n📊 Trend Analysis:');
  
  const movingAverages = [];
  for (let i = 0; i < history.length; i++) {
    const start = Math.max(0, i - 6);
    const window = history.slice(start, i + 1);
    const avg = window.reduce((sum, entry) => sum + entry.percentage, 0) / window.length;
    movingAverages.push(avg);
  }
  
  const currentMA = movingAverages[movingAverages.length - 1];
  const previousMA = movingAverages.length > 1 ? movingAverages[movingAverages.length - 2] : currentMA;
  
  console.log(`  7-day Moving Average: ${currentMA.toFixed(1)}% (${(currentMA - previousMA).toFixed(1)}%)`);
  
  if (currentMA > previousMA) {
    console.log('  📈 Trend: Improving');
  } else if (currentMA < previousMA) {
    console.log('  📉 Trend: Declining');
  } else {
    console.log('  📌 Trend: Stable');
  }
}

function generateComplianceSummary(monitor) {
  let history = [];
  if (fs.existsSync(monitor.historyFile)) {
    try {
      const historyContent = fs.readFileSync(monitor.historyFile, 'utf8');
      history = JSON.parse(historyContent);
    } catch (error) {
      console.error('Error loading compliance history for summary:', error.message);
    }
  }
  
  if (history.length === 0) {
    console.log('No compliance history available for summary');
    return;
  }
  
  const trend = calculateTrend(history);
  const averageScore = calculateAverage(history);
  
  const summary = {
    currentCompliance: history[history.length - 1].percentage,
    trend: trend,
    averageCompliance: averageScore,
    totalScans: history.length,
    bestCompliance: Math.max(...history.map(h => h.percentage)),
    worstCompliance: Math.min(...history.map(h => h.percentage)),
    currentViolations: {
      critical: history[history.length - 1].criticalViolations,
      high: history[history.length - 1].highViolations,
      medium: history[history.length - 1].mediumViolations,
      low: history[history.length - 1].lowViolations
    }
  };
  
  const summaryFile = path.join(monitor.reportsDir, 'compliance-summary.json');
  fs.writeFileSync(summaryFile, JSON.stringify(summary, null, 2));
  
  console.log('\n📈 Compliance Summary:');
  console.log(`  Current Compliance: ${summary.currentCompliance}%`);
  console.log(`  Trend: ${trend >= 0 ? '+' : ''}${trend.toFixed(1)}%`);
  console.log(`  Average Compliance: ${summary.averageCompliance.toFixed(1)}%`);
  console.log(`  Total Scans: ${summary.totalScans}`);
  console.log(`  Best/Worst: ${summary.bestCompliance}% / ${summary.worstCompliance}%`);
  console.log(`  Current Violations: ${summary.currentViolations.critical} critical, ${summary.currentViolations.high} high, ${summary.currentViolations.medium} medium, ${summary.currentViolations.low} low`);
  
  generateTrendAnalysis(history);
}

module.exports = {
  saveDetailedReport,
  updateComplianceHistory,
  generateComplianceSummary,
  generateTrendAnalysis,
  calculateTrend,
  calculateAverage
};
