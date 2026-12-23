export function Valve_OnPulse(item, Code) {
  HMIRuntime.Trace("Valve " + Code);
}

export function Pump_OnPulse(item, Code) {
  HMIRuntime.Trace("Pump " + Code);
}
