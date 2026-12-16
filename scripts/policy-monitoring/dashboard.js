const fs = require('fs');
const path = require('path');
const { calculateTrend, calculateAverage } = require('./reports');

function getTrendClass(history) {
  if (history.length < 2) return 'trend-stable';
  
  const current = history[history.length - 1].percentage;
  const previous = history[history.length - 2].percentage;
  
  if (current > previous) return 'trend-up';
  if (current < previous) return 'trend-down';
  return 'trend-stable';
}

function getViolationWidth(count, entry) {
  const total = entry.criticalViolations + entry.highViolations + entry.mediumViolations + entry.lowViolations;
  return total > 0 ? (count / total) * 100 : 0;
}

function buildMetricsSection(history) {
  const latest = history[history.length - 1];
  const trendClass = getTrendClass(history);
  const trendValue = calculateTrend(history);
  const avgValue = calculateAverage(history);
  
  return `
        <div class="metrics">
            <div class="metric-card">
                <h3>Current Compliance</h3>
                <div class="metric-value">${latest.percentage}%</div>
                <p>Overall policy compliance score</p>
            </div>
            
            <div class="metric-card">
                <h3>Compliance Trend</h3>
                <div class="metric-value ${trendClass}">
                    ${trendValue >= 0 ? '+' : ''}${trendValue.toFixed(1)}%
                </div>
                <p>Change from previous scan</p>
            </div>
            
            <div class="metric-card">
                <h3>Average Compliance</h3>
                <div class="metric-value">${avgValue.toFixed(1)}%</div>
                <p>Average over ${history.length} scans</p>
            </div>
            
            <div class="metric-card">
                <h3>Critical Violations</h3>
                <div class="metric-value">${latest.criticalViolations}</div>
                <p>Current critical policy violations</p>
            </div>
        </div>
  `;
}

function buildViolationBreakdown(history) {
  const latest = history[history.length - 1];
  
  return `
        <div class="chart">
            <h3>Violation Breakdown</h3>
            <div class="violation-level">
                <span>Critical (${latest.criticalViolations})</span>
                <div class="violation-bar critical" style="width: ${getViolationWidth(latest.criticalViolations, latest)}%"></div>
            </div>
            <div class="violation-level">
                <span>High (${latest.highViolations})</span>
                <div class="violation-bar high" style="width: ${getViolationWidth(latest.highViolations, latest)}%"></div>
            </div>
            <div class="violation-level">
                <span>Medium (${latest.mediumViolations})</span>
                <div class="violation-bar medium" style="width: ${getViolationWidth(latest.mediumViolations, latest)}%"></div>
            </div>
            <div class="violation-level">
                <span>Low (${latest.lowViolations})</span>
                <div class="violation-bar low" style="width: ${getViolationWidth(latest.lowViolations, latest)}%"></div>
            </div>
        </div>
  `;
}

function buildHistoryTable(history) {
  const recentEntries = history.slice(-10).reverse();
  
  const rows = recentEntries.map(entry => `
                    <tr>
                        <td><div class="timestamp">${new Date(entry.timestamp).toLocaleString()}</div>${new Date(entry.timestamp).toLocaleDateString()}<br>${new Date(entry.timestamp).toLocaleTimeString()}</td>
                        <td>${entry.percentage}%</td>
                        <td>${entry.level}</td>
                        <td>${entry.criticalViolations}</td>
                        <td>${entry.highViolations}</td>
                        <td>${entry.mediumViolations}</td>
                        <td>${entry.lowViolations}</td>
                    </tr>
  `).join('');
  
  return `
        <div class="chart">
            <h3>Compliance History (Last ${Math.min(history.length, 10)} Scans)</h3>
            <table class="history-table">
                <thead>
                    <tr>
                        <th>Date/Time</th>
                        <th>Score</th>
                        <th>Level</th>
                        <th>Critical</th>
                        <th>High</th>
                        <th>Medium</th>
                        <th>Low</th>
                    </tr>
                </thead>
                <tbody>
                    ${rows}
                </tbody>
            </table>
        </div>
  `;
}

function buildRecommendations() {
  return `
        <div class="chart">
            <h3>Recommendations</h3>
            <ul>
                <li>Address all critical policy violations immediately</li>
                <li>Review high severity violations and create improvement plan</li>
                <li>Schedule regular policy compliance reviews</li>
                <li>Integrate policy checks into CI/CD pipeline</li>
                <li>Provide policy training for development team</li>
            </ul>
        </div>
  `;
}

function generateDashboardHTML(history) {
  const metricsSection = buildMetricsSection(history);
  const violationBreakdown = buildViolationBreakdown(history);
  const historyTable = buildHistoryTable(history);
  const recommendations = buildRecommendations();
  
  return `
<!DOCTYPE html>
<html lang="en">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <title>MCS Policy Compliance Dashboard</title>
    <style>
        body { font-family: Arial, sans-serif; margin: 20px; color: #333; }
        .dashboard { max-width: 1200px; margin: 0 auto; }
        .header { background: #2c3e50; color: white; padding: 20px; border-radius: 5px; margin-bottom: 20px; }
        .metrics { display: grid; grid-template-columns: repeat(auto-fit, minmax(200px, 1fr)); gap: 15px; margin-bottom: 20px; }
        .metric-card { background: white; border: 1px solid #ddd; padding: 15px; border-radius: 5px; box-shadow: 0 2px 4px rgba(0,0,0,0.1); }
        .metric-card h3 { margin-top: 0; color: #2c3e50; }
        .metric-value { font-size: 24px; font-weight: bold; }
        .trend-up { color: #27ae60; }
        .trend-down { color: #e74c3c; }
        .trend-stable { color: #f39c12; }
        .chart { background: white; border: 1px solid #ddd; padding: 20px; border-radius: 5px; margin-bottom: 20px; }
        .violation-level { display: flex; justify-content: space-between; margin-bottom: 10px; }
        .violation-bar { height: 20px; background: #3498db; border-radius: 3px; }
        .critical { background: #e74c3c; }
        .high { background: #e67e22; }
        .medium { background: #f39c12; }
        .low { background: #2ecc71; }
        .history-table { width: 100%; border-collapse: collapse; margin-top: 20px; }
        .history-table th, .history-table td { padding: 10px; text-align: left; border-bottom: 1px solid #ddd; }
        .history-table th { background: #f2f2f2; }
        .timestamp { font-size: 12px; color: #7f8c8d; }
    </style>
</head>
<body>
    <div class="dashboard">
        <div class="header">
            <h1>MCS Policy Compliance Dashboard</h1>
            <p>Real-time monitoring of engineering policy compliance</p>
        </div>
        
        ${metricsSection}
        
        ${violationBreakdown}
        
        ${historyTable}
        
        ${recommendations}
    </div>
</body>
</html>
  `;
}

function generateComplianceDashboard(monitor) {
  let history = [];
  if (fs.existsSync(monitor.historyFile)) {
    try {
      const historyContent = fs.readFileSync(monitor.historyFile, 'utf8');
      history = JSON.parse(historyContent);
    } catch (error) {
      console.error('Error loading compliance history for dashboard:', error.message);
      return;
    }
  }
  
  if (history.length === 0) {
    console.log('No compliance history available for dashboard');
    return;
  }
  
  const dashboardHTML = generateDashboardHTML(history);
  const dashboardFile = path.join(monitor.reportsDir, 'compliance-dashboard.html');
  fs.writeFileSync(dashboardFile, dashboardHTML);
  
  console.log(`🌐 Generated compliance dashboard: ${dashboardFile}`);
}

module.exports = {
  generateComplianceDashboard,
  generateDashboardHTML,
  getTrendClass,
  getViolationWidth,
  buildMetricsSection,
  buildViolationBreakdown,
  buildHistoryTable,
  buildRecommendations
};
