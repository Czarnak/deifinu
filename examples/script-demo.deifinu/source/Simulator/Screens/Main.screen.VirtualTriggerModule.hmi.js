export function ShowClock(item) {
  return new Date().toISOString().slice(11, 19);
}

export function RecordSetpoint(item, triggerDataSet) {
  const sample = triggerDataSet.Item("Setpoint");
  if (sample.HasChanged) Tags("LastSetpoint").Write(sample.Value);
}
