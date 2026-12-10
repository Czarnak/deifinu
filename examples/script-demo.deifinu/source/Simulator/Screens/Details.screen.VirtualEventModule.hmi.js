export function Details_OnLoaded() {
  Screen.Items("DetailsStatus").Text = "Details ready";
}

export function CloseDetails_OnDown() {
  const writes = Tags("PopupWrites");
  writes.Write(writes.Read() + 1);
  HMIRuntime.UI.SysFct.ClosePopup("/DetailsPopup");
}
