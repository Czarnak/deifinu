import ts from "typescript";
import type { AnalysisContext } from "./context";
import { unifiedPathForType } from "./unified";

/** Project code can use every spelling from the reference, including its type names. */
export function isUnifiedSymbol(ctx: AnalysisContext, symbol: ts.Symbol | undefined): symbol is ts.Symbol {
  const declarations = symbol?.declarations;
  if (!declarations?.length) return false;
  const library = ctx.program.getSourceFile("/unified.d.ts");
  return Boolean(library && declarations.every(declaration => declaration.getSourceFile() === library));
}

/** Resolve a direct host path only when each segment belongs to the bundled declarations. */
export function hostName(ctx: AnalysisContext, expr: ts.Expression): string | undefined {
  if (ts.isIdentifier(expr)) {
    const root = ctx.checker.getSymbolAtLocation(expr);
    if (isUnifiedSymbol(ctx, root)) return root.name;
  } else if (ts.isPropertyAccessExpression(expr)) {
    const member = ctx.checker.getSymbolAtLocation(expr.name);
    if (!isUnifiedSymbol(ctx, member)) return;
    const parent = hostName(ctx, expr.expression);
    if (parent) return parent + "." + member.name;
  }
}

/** Resolves inferred receivers such as a tag held in a local variable. */
export function unifiedMemberPath(ctx: AnalysisContext, access: ts.PropertyAccessExpression) {
  const member = ctx.checker.getSymbolAtLocation(access.name);
  if (!isUnifiedSymbol(ctx, member)) return;
  const receiver = ctx.checker.getTypeAtLocation(access.expression).getSymbol();
  if (isUnifiedSymbol(ctx, receiver)) return unifiedPathForType(receiver.name, member.name);
}
