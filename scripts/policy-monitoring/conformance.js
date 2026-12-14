const fs = require('fs');
const path = require('path');
const { calculateTrend, calculateAverage } = require('./reports');

function generateRecommendations(history) {
  const recommendations = [];
  const current = history[history.length - 1];
  
  if (current.criticalViolations > 0) {
    recommendations.push({
      priority: 'high',
      recommendation: 'Immediately address all critical policy violations',
      impact: 'Critical violations can lead to system failures or security issues'
    });
  }
  
  if (current.highViolations > 2) {
    recommendations.push({
      priority: 'high',
      recommendation: 'Review and address high severity policy violations',
      impact: 'High severity violations can affect system reliability and performance'
    });
  }
  
  if (current.percentage < 80) {
    recommendations.push({
      priority: 'medium',
      recommendation: 'Improve overall policy compliance',
      impact: 'Better compliance leads to more robust and maintainable code'
    });
  }
  
  if (calculateTrend(history) < -5) {
    recommendations.push({
      priority: 'medium',
      recommendation: 'Investigate declining compliance trend',
      impact: 'Declining compliance may indicate process or training issues'
    });
  }
  
  recommendations.push({
    priority: 'low',
    recommendation: 'Schedule regular policy compliance reviews',
    impact: 'Regular reviews help maintain high compliance standards'
  });
  
  return recommendations;
}

function generateConformanceReport(monitor) {
  console.log('\n📋 Generating Policy Conformance Report...');
  
  let history = [];
  if (fs.existsSync(monitor.historyFile)) {
    try {
      const historyContent = fs.readFileSync(monitor.historyFile, 'utf8');
      history = JSON.parse(historyContent);
    } catch (error) {
      console.error('Error loading compliance history:', error.message);
    }
  }
  
  if (history.length === 0) {
    console.log('No compliance history available');
    return;
  }
  
  const totalScans = history.length;
  const compliantScans = history.filter(h => h.percentage >= 85).length;
  const conformanceRate = (compliantScans / totalScans) * 100;
  
  const conformanceReport = {
    period: {
      start: history[0].timestamp,
      end: history[history.length - 1].timestamp
    },
    totalScans: totalScans,
    compliantScans: compliantScans,
    conformanceRate: conformanceRate,
    averageCompliance: calculateAverage(history),
    trend: calculateTrend(history),
    policyCoverage: monitor.engine.policies.length,
    recommendations: generateRecommendations(history)
  };
  
  const reportFile = path.join(monitor.reportsDir, 'policy-conformance-report.json');
  fs.writeFileSync(reportFile, JSON.stringify(conformanceReport, null, 2));
  
  console.log(`📊 Generated conformance report: ${reportFile}`);
  console.log(`   Conformance Rate: ${conformanceReport.conformanceRate.toFixed(1)}%`);
  console.log(`   Average Compliance: ${conformanceReport.averageCompliance.toFixed(1)}%`);
  console.log(`   Trend: ${conformanceReport.trend}%`);
}

module.exports = {
  generateConformanceReport,
  generateRecommendations
};
