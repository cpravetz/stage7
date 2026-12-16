#!/usr/bin/env node

/**
 * Policy Monitoring System - CLI Entry Point
 * 
 * This script provides continuous monitoring of policy compliance
 * and generates reports for tracking policy conformance over time.
 */

require('./policy-monitoring/cli');

// Export for use in other scripts
const { PolicyMonitoringSystem } = require('./policy-monitoring/index');
module.exports = { PolicyMonitoringSystem };
