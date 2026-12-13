const { defineConfig, devices } = require("@playwright/test");

module.exports = defineConfig({
  testDir: "./e2e",
  workers: 1,
  timeout: 60000,
  use: { actionTimeout: 10000, baseURL: "http://127.0.0.1:3999", httpCredentials: { username: "admin", password: "pw" } },
  projects: [
    { name: "desktop", use: { ...devices["Desktop Chrome"] } },
    { name: "iphone13", use: { ...devices["iPhone 13"], browserName: "chromium" } },
    { name: "pixel7", use: { ...devices["Pixel 7"] } },
  ],
  webServer: { command: "node test/e2e-server.js", url: "http://127.0.0.1:3999/api/concerts", reuseExistingServer: false },
});
