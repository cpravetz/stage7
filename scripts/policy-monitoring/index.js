const fs = require('fs');
const path = require('path');
const { PolicyEnforcementEngine } = require('../policy-enforcement');
const { saveDetailedReport, updateComplianceHistory, generateComplianceSummary } = require('./reports');
const { generateComplianceDashboard } = require('./dashboard');
const { generateConformanceReport } = require('./conformance');
const { runContinuousMonitoring } = require('./monitoring');

class PolicyMonitoringSystem {
  constructor() {
    this.engine = new PolicyEnforcementEngine();
    this.reportsDir = path.join(__dirname, '../reports/policy-compliance');
    this.historyFile = path.join(this.reportsDir, 'compliance-history.json');
    this.currentReport = null;
    
    if (!fs.existsSync(this.reportsDir)) {
      fs.mkdirSync(this.reportsDir, { recursive: true });
    }
  }
  
  runComplianceScan() {
    console.log('🔍 Running Policy Compliance Scan...');
    
    const policiesLoaded = this.engine.loadPolicies();
    if (!policiesLoaded) {
      console.error('❌ Failed to load policies. Aborting scan.');
      return false;
    }
    
    this.currentReport = this.engine.generateComplianceReport();
    
    saveDetailedReport(this);
    updateComplianceHistory(this);
    generateComplianceSummary(this);
    
    return true;
  }
  
  generateComplianceDashboard() {
    return generateComplianceDashboard(this);
  }
  
  generateConformanceReport() {
    return generateConformanceReport(this);
  }
  
  runContinuousMonitoring(intervalMinutes = 60) {
    return runContinuousMonitoring(this, intervalMinutes);
  }
}

module.exports = { PolicyMonitoringSystem };
