/** True when the label names both surveys ("Domestic and International"): one link opens both. */
export function isBothSurveys(surveyType: string): boolean {
  return surveyType.includes(' and ');
}

/** "Domestic survey", or "Domestic and International surveys" when one link opens both. */
export function surveyPhrase(surveyType: string): string {
  return `${surveyType} ${isBothSurveys(surveyType) ? 'surveys' : 'survey'}`;
}

/**
 * "CSQ 2026 H2 · Domestic survey": how the participant e-mails name the
 * cycle and the survey; a customer in both surveys of a cycle gets one link
 * for both ("CSQ 2026 H2 · Domestic and International surveys").
 */
export function surveyHeading(cycleName: string, surveyType: string): string {
  return `${cycleName} · ${surveyPhrase(surveyType)}`;
}
