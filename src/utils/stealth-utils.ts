/** Typing, clicking and pausing the way a person does. Speeds come from CONFIG. */

import type { Page } from "patchright";
import { CONFIG } from "../config.js";
import { sleep } from "./async.js";

// ============================================================================
// Helper Functions
// ============================================================================

/**
 * Generate random integer between min and max (inclusive)
 */
export function randomInt(min: number, max: number): number {
  return Math.floor(Math.random() * (max - min + 1)) + min;
}

/**
 * Generate random float between min and max
 */
export function randomFloat(min: number, max: number): number {
  return Math.random() * (max - min) + min;
}

/**
 * Generate Gaussian (normal) distributed random number
 * Uses Box-Muller transform
 */
export function gaussian(mean: number, stdDev: number): number {
  const u1 = Math.random();
  const u2 = Math.random();
  const z0 = Math.sqrt(-2.0 * Math.log(u1)) * Math.cos(2.0 * Math.PI * u2);
  return z0 * stdDev + mean;
}

// ============================================================================
// Random Delays
// ============================================================================

/**
 * Add a random delay to simulate human thinking/reaction time
 * Uses normal distribution for more realistic delays
 *
 * @param minMs Minimum delay in milliseconds (default: from CONFIG)
 * @param maxMs Maximum delay in milliseconds (default: from CONFIG)
 */
export async function randomDelay(minMs?: number, maxMs?: number): Promise<void> {
  minMs = minMs ?? CONFIG.minDelayMs;
  maxMs = maxMs ?? CONFIG.maxDelayMs;

  if (!CONFIG.stealthEnabled || !CONFIG.stealthRandomDelays) {
    // Fixed delay (average)
    const target = minMs === maxMs ? minMs : (minMs + maxMs) / 2;
    if (target > 0) {
      await sleep(target);
    }
    return;
  }

  // Use normal distribution for more realistic delays
  // Mean at 60% of range, standard deviation of 20% of range
  const mean = minMs + (maxMs - minMs) * 0.6;
  const stdDev = (maxMs - minMs) * 0.2;

  let delay = gaussian(mean, stdDev);
  delay = Math.max(minMs, Math.min(maxMs, delay)); // Clamp to range

  await sleep(delay);
}

// ============================================================================
// Human Typing
// ============================================================================

/**
 * Replace the content of `selector` with `text`, typing like a person.
 *
 * At most `CONFIG.typingMaxMs` is spent on individual keystrokes; the rest is
 * inserted in one go, the way people paste a long prompt. Control characters
 * are always inserted, never pressed: a typed newline would submit the form
 * halfway through the text, and a typed tab would leave the field.
 */
export async function humanType(page: Page, selector: string, text: string): Promise<void> {
  if (!CONFIG.stealthEnabled || !CONFIG.stealthHumanTyping) {
    await page.fill(selector, text);
    return;
  }

  await page.fill(selector, "");
  await page.click(selector);
  await randomDelay(30, 100);

  const min = Math.max(1, Math.min(CONFIG.typingWpmMin, CONFIG.typingWpmMax));
  const max = Math.max(min, CONFIG.typingWpmMax);
  // An average word is five characters.
  const msPerChar = 60_000 / (randomInt(min, max) * 5);
  const deadline = Date.now() + CONFIG.typingMaxMs;

  const chars = Array.from(text);
  let typed = 0;
  for (; typed < chars.length && Date.now() < deadline; typed++) {
    const char = chars[typed];
    if (/\p{Cc}/u.test(char)) await page.keyboard.insertText(char);
    else await page.keyboard.type(char);
    const pause = /[.!?,]/.test(char) ? randomFloat(1, 1.4) : randomFloat(0.5, 0.9);
    await sleep(msPerChar * pause);
  }
  if (typed < chars.length) await page.keyboard.insertText(chars.slice(typed).join(""));
  await randomDelay(50, 120);
}

// ============================================================================
// Mouse Movement
// ============================================================================

/**
 * Move mouse in a realistic curved path to target coordinates
 * Uses Bezier-like curves with jitter for natural movement
 *
 * @param page Playwright page instance
 * @param targetX Target X coordinate (default: random)
 * @param targetY Target Y coordinate (default: random)
 * @param steps Number of steps in movement (default: random 10-25)
 */
export async function randomMouseMovement(
  page: Page,
  targetX?: number,
  targetY?: number,
  steps?: number
): Promise<void> {
  if (!CONFIG.stealthEnabled || !CONFIG.stealthMouseMovements) {
    return;
  }

  const viewport = page.viewportSize() || CONFIG.viewport;

  targetX = targetX ?? randomInt(100, viewport.width - 100);
  targetY = targetY ?? randomInt(100, viewport.height - 100);
  steps = steps ?? randomInt(10, 25);

  // Start from a random position (we don't know current position)
  const startX = randomInt(0, viewport.width);
  const startY = randomInt(0, viewport.height);

  // Generate curved path using Bezier-like curve
  for (let step = 0; step < steps; step++) {
    const progress = step / steps;

    // Add some randomness to create a natural curve
    const curveOffsetX = Math.sin(progress * Math.PI) * randomInt(-50, 50);
    const curveOffsetY = Math.cos(progress * Math.PI) * randomInt(-30, 30);

    let currentX = startX + (targetX - startX) * progress + curveOffsetX;
    let currentY = startY + (targetY - startY) * progress + curveOffsetY;

    // Add micro-jitter (humans never move in perfectly straight lines)
    const jitterX = randomFloat(-3, 3);
    const jitterY = randomFloat(-3, 3);

    currentX = Math.max(0, Math.min(viewport.width, currentX + jitterX));
    currentY = Math.max(0, Math.min(viewport.height, currentY + jitterY));

    await page.mouse.move(currentX, currentY);

    // Variable delay between movements (faster in middle, slower at ends)
    const delay = 10 + 20 * Math.abs(0.5 - progress);
    await sleep(delay);
  }
}

// ============================================================================
// Realistic Click
// ============================================================================

/**
 * Click an element with realistic human behavior
 * Includes mouse movement, pause, and click
 *
 * @param page Playwright page instance
 * @param selector CSS selector of element to click
 * @param withMouseMovement Whether to move mouse first (default: true)
 */
export async function realisticClick(
  page: Page,
  selector: string,
  withMouseMovement: boolean = true
): Promise<void> {
  if (!CONFIG.stealthEnabled || !CONFIG.stealthMouseMovements) {
    await page.click(selector);
    return;
  }

  if (withMouseMovement) {
    // Move mouse to element
    const element = await page.$(selector);
    if (element) {
      const box = await element.boundingBox();
      if (box) {
        // Don't click exactly in center (humans are imperfect)
        const offsetX = randomFloat(-box.width * 0.2, box.width * 0.2);
        const offsetY = randomFloat(-box.height * 0.2, box.height * 0.2);

        const targetX = box.x + box.width / 2 + offsetX;
        const targetY = box.y + box.height / 2 + offsetY;

        await randomMouseMovement(page, targetX, targetY);
      }
    }
  }

  // Small pause before clicking
  await randomDelay(100, 300);

  // Click
  await page.click(selector);

  // Small pause after clicking
  await randomDelay(150, 400);
}
