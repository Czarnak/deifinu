export function Hold_OnDown(item, x, y, modifiers, trigger) {
  Tags("Pressed").Write(true);
}

export function Hold_OnUp(item, x, y, modifiers, trigger) {
  Tags("Pressed").Write(false);
}

export function Loop_OnDown(item, x, y, modifiers, trigger) {
  while (true) {}
}

export function Gap_OnDown(item, x, y, modifiers, trigger) {
  HMIRuntime.UI.SysFct.ChangeScreenNext();
}

export function Trace_OnDown(item, x, y, modifiers, trigger) {
  HMIRuntime.Trace("Synthetic trace message", 2);
}
export function Main_OnLoaded(item) {
  const { Width } = Screen.Items("Hint");
  if (item.Name === Screen.Name && Width > 0) Screen.Items("Readout").Text = "Ready for input";
}
export function Setpoint_OnInputFinished(item, value) {
  if (item.Name !== "Setpoint" || Tags("Setpoint").Read() !== value) return;
  Screen.Items("Readout").Text = `${value} accepted`;
  Screen.Items("Hint").Visible = false;
}

export function OpenPopup_OnDown() {
  HMIRuntime.UI.SysFct.OpenScreenInPopup("DetailsPopup", "Details", true, "Details panel", 24, 24, false);
}

export function NextScreen_OnDown() {
  HMIRuntime.UI.SysFct.ChangeScreen("Next", "");
  HMIRuntime.UI.SysFct.SetFocusOnElement("Back screen");
}

export function FocusInput_OnDown() {
  HMIRuntime.UI.SysFct.SetFocusOnElement("./Setpoint");
}

export function Guarded_OnDown() {
  if (HMIRuntime.UserManagement.HasUserRole("Can operate")) {
    Tags("GuardedAllowed").Write(true);
  }
}

export function NotSimulated_OnDown() {
  HMIRuntime.FileSystem.ReadFile("/simulator/demo.txt", "UTF-8")
    .then(() => HMIRuntime.Trace("Unexpected file success", 2))
    .catch(() => HMIRuntime.Trace("Unexpected file failure", 2));
  HMIRuntime.Trace("Simulator continued", 2);
}

export function Login_OnDown() {
  HMIRuntime.UI.UserManagement.SysFct.ShowLoginDialog();
}

export function Logoff_OnDown() {
  HMIRuntime.UI.SysFct.LogOff();
}
