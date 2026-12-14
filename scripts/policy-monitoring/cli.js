#!/usr/bin/env node

const { PolicyMonitoringSystem } = require('./index');
const { parseArgs, dispatchCommand } = require('./args');

const monitor = new PolicyMonitoringSystem();
const parsed = parseArgs(process.argv);
dispatchCommand(monitor, parsed);
