/**
 * Customer-facing vehicle labels: the one place these names are written (owner, 30 Dec 2026, #1395).
 * Each name carries its American equivalent, so visitors know which car they are choosing.
 *
 * Labels only. Stored booking identifiers do not change: "Minibus (5–7 passengers)" stays in records
 * although the vehicle now carries up to eight, because existing bookings, payments and webhooks use it.
 */

import { BUSINESS_CLASS_MAX_PASSENGERS, MINIBUS_MAX_PASSENGERS } from "./passenger-limits";

export const MINIBUS_INTERNAL_TYPE = "Minibus (5–7 passengers)";
export const MINIBUS_CUSTOMER_NAME = "8-Seater Minibus (Passenger Van)";
export const MINIBUS_CUSTOMER_DESCRIPTION = `Up to ${MINIBUS_MAX_PASSENGERS} passengers`;

export const SALOON_CUSTOMER_NAME = "Standard Saloon (Sedan)";
export const SALOON_CUSTOMER_DESCRIPTION = "1–4 passengers";

export const ESTATE_CUSTOMER_NAME = "Large Luggage Car (Estate)";
export const ESTATE_CUSTOMER_DESCRIPTION = "Up to 4 large suitcases + 2\u00a0small\u00a0bags";

/** Customer label only. Stored bookings stay "Executive Saloon (1–4 passengers)". */
export const EXECUTIVE_CUSTOMER_NAME = "Business Class (Executive Sedan)";
export const EXECUTIVE_CUSTOMER_CAPACITY = `1–${BUSINESS_CLASS_MAX_PASSENGERS} passengers`;
export const EXECUTIVE_CUSTOMER_DESCRIPTION = "Premium executive vehicle";

export function isBusinessClassLabel(vehicleType: string | null | undefined): boolean {
  const value = String(vehicleType ?? "").toLowerCase();
  return value.includes("executive") || value.includes("business class");
}

export function isMinibusVehicleType(vehicleType: string | null | undefined): boolean {
  return String(vehicleType ?? "").toLowerCase().includes("minibus");
}

export function vehicleCustomerLabel(vehicleType: string | null | undefined): string {
  const value = String(vehicleType ?? "");
  if (isMinibusVehicleType(value)) return MINIBUS_CUSTOMER_NAME;
  if (isBusinessClassLabel(value)) return EXECUTIVE_CUSTOMER_NAME;
  if (value.toLowerCase().includes("estate")) return ESTATE_CUSTOMER_NAME;
  if (value.toLowerCase().includes("saloon")) return SALOON_CUSTOMER_NAME;
  return value || "Vehicle";
}

/** Customer confirmation wording. Stored booking type is unchanged. */
export function customerFacingVehicleName(vehicle?: string | null): string {
  const value = String(vehicle ?? "");
  if (!value) return "";
  if (isBusinessClassLabel(value)) return EXECUTIVE_CUSTOMER_NAME;
  if (isMinibusVehicleType(value)) return MINIBUS_CUSTOMER_NAME;
  if (value.toLowerCase().includes("estate")) return ESTATE_CUSTOMER_NAME;
  if (value.toLowerCase().includes("saloon")) return SALOON_CUSTOMER_NAME;
  return value;
}

export function vehicleCustomerDescription(vehicleType: string | null | undefined): string {
  const value = String(vehicleType ?? "");
  if (isBusinessClassLabel(value)) return EXECUTIVE_CUSTOMER_DESCRIPTION;
  if (isMinibusVehicleType(value)) return MINIBUS_CUSTOMER_DESCRIPTION;
  if (value.toLowerCase().includes("estate")) return ESTATE_CUSTOMER_DESCRIPTION;
  if (value.toLowerCase().includes("saloon")) return SALOON_CUSTOMER_DESCRIPTION;
  return value;
}

export function vehicleCustomerFullName(vehicleType: string | null | undefined): string {
  return vehicleCustomerLabel(vehicleType);
}
