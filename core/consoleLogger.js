const chalk = require("chalk");

function shouldUseColor() {
  if (process.env.NODE_ENV === "production" || process.env.NO_COLOR) {
    return false;
  }
  return Boolean(process.stdout && process.stdout.isTTY);
}

function formatLine(level, message) {
  return `[${new Date().toISOString()}] [${level}] ${message}`;
}

class ConsoleLogger {
  static info(message) {
    const line = formatLine("INFO", message);
    console.log(shouldUseColor() ? chalk.blue.bold(line) : line);
  }

  static warn(message) {
    const line = formatLine("WARN", message);
    console.warn(shouldUseColor() ? chalk.yellow(line) : line);
  }

  static error(message) {
    const line = formatLine("ERROR", message);
    console.error(shouldUseColor() ? chalk.red.bold(line) : line);
  }

  static success(message) {
    const line = formatLine("OK", message);
    console.log(shouldUseColor() ? chalk.green.bold(line) : line);
  }

  static verbose(message) {
    const line = formatLine("DEBUG", message);
    console.log(shouldUseColor() ? chalk.hex("#8b4ccf").bold(line) : line);
  }
}

module.exports = ConsoleLogger;
