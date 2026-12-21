import { expect } from "@playwright/test";

export async function expectSceneScreenshot(scene, name) {
  await scene.scrollIntoViewIfNeeded();

  const placement = await scene.evaluate((element) => {
    const wrapper = element.closest(".screen-inspector__render-size");
    const view = element.ownerDocument.defaultView;
    const { left, top } = wrapper.style;
    const rect = element.getBoundingClientRect();
    const x = rect.x + view.scrollX;
    const y = rect.y + view.scrollY;

    // Keep the live scene and its styles, but remove the viewer's fractional placement.
    wrapper.style.left = `${Math.round(x) - x}px`;
    wrapper.style.top = `${Math.round(y) - y}px`;

    const aligned = element.getBoundingClientRect();
    return { left, top, x: aligned.x + view.scrollX, y: aligned.y + view.scrollY };
  });

  try {
    expect(placement.x).toBeCloseTo(Math.round(placement.x), 3);
    expect(placement.y).toBeCloseTo(Math.round(placement.y), 3);
    await expect(scene).toHaveScreenshot(name, { animations: "disabled" });
  } finally {
    await scene.evaluate((element, { left, top }) => {
      const wrapper = element.closest(".screen-inspector__render-size");
      wrapper.style.left = left;
      wrapper.style.top = top;
    }, placement);
  }
}
