const two = (value: number): string => String(value).padStart(2, '0')

/** "crm-api-backend-build-clientone" becomes "crm-api-backend-build-clientone-28-12-2026-03-02.war": day, month, year and 24-hour time. */
export const stampedName = (buildName: string, at: Date): string =>
  `${buildName}-${two(at.getDate())}-${two(at.getMonth() + 1)}-${at.getFullYear()}-${two(at.getHours())}-${two(at.getMinutes())}.war`

/** The part before the date and time. People wrote the date in several ways, so every group of digits at the end counts. */
export const buildNameOf = (fileName: string): string | null => /^(.*?[^\d-])(?:-\d{2,4}){2,}\.war$/i.exec(fileName)?.[1] ?? null
