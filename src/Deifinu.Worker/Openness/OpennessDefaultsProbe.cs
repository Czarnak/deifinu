using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Reflection;
using System.Runtime.ExceptionServices;
using System.Text;
using Deifinu.Contracts.Protocol;
using Deifinu.Contracts.Worker;
using Deifinu.Worker.Dispatch;
using Deifinu.Worker.Export;
using Siemens.Engineering;
using Siemens.Engineering.HmiUnified;
using Siemens.Engineering.HmiUnified.UI.Screens;

namespace Deifinu.Worker.Openness;

/// <summary>
/// The write step W1 of the live-Openness plan: a scratch screen with one item of each probed type, every readable
/// attribute of the screen and the items written to <c>defaults.json</c>, the screen's VCI export next to it, and
/// the screen deleted again whatever happens.
/// </summary>
internal static class OpennessDefaultsProbe
{
    private static readonly UTF8Encoding Utf8 = new(encoderShouldEmitUTF8Identifier: false);

    public static void Run(
        HmiSoftware software,
        string workFolder,
        HmiDefaultsProbeResult result,
        RequestContext context
    )
    {
        var name = DefaultsProbePlan.ScreenName(DateTime.UtcNow);
        result.ScreenName = name;
        var items = new List<Dictionary<string, object?>>();
        var document = new Dictionary<string, object?>
        {
            ["tiaPortal"] = "V21.1",
            ["deviceName"] = result.DeviceName,
            ["softwareName"] = result.SoftwareName,
            ["deviceType"] = result.DeviceType,
            ["screen"] = null,
            ["items"] = items,
        };
        var total = DefaultsProbePlan.ItemTypes.Count + 2;
        var done = 0;
        context.Report(done, total, "Creating scratch screen " + name);
        var screen = software.Screens.Create(name);
        try
        {
            var create = CreateMethod(screen);
            foreach (var type in DefaultsProbePlan.ItemTypes)
            {
                context.Cancellation.ThrowIfCancellationRequested();
                var shortName = type.Substring(type.LastIndexOf('.') + 1);
                context.Report(++done, total, "Item " + shortName);
                items.Add(Probe(screen, create, type, shortName, result));
            }

            context.Report(++done, total, "Screen attributes and export");
            document["screen"] = Read((IEngineeringObject)(object)screen, depth: 0);
            Export(screen, name, workFolder, result);
        }
        finally
        {
            Delete(screen, name, result);
        }

        File.WriteAllText(
            Path.Combine(workFolder, "defaults.json"),
            ProtocolJson.Serialize(document),
            Utf8
        );
        context.Report(total, total);
    }

    private static Dictionary<string, object?> Probe(
        HmiScreen screen,
        MethodInfo create,
        string type,
        string shortName,
        HmiDefaultsProbeResult result
    )
    {
        var entry = new Dictionary<string, object?>
        {
            ["openness"] = shortName,
            ["name"] = DefaultsProbePlan.ItemName(type),
        };
        try
        {
            var itemType = create.DeclaringType!.Assembly.GetType(type, throwOnError: false)
                ?? throw new InvalidOperationException(
                    "TIA Portal V21.1 has no type " + type + "."
                );
            var item = Invoke(
                create.MakeGenericMethod(itemType),
                screen.ScreenItems,
                DefaultsProbePlan.ItemName(type)
            );
            entry["attributes"] = Read((IEngineeringObject)item!, depth: 0);
            result.Probed.Add(shortName);
        }
        catch (Exception exception) when (!IsGone(exception))
        {
            entry["error"] = exception.Message;
            result.Failed.Add(shortName + ": " + exception.Message);
        }

        return entry;
    }

    /// <summary>Every readable attribute, nested parts followed to <see cref="DefaultsProbePlan.MaximumDepth"/>.</summary>
    private static Dictionary<string, object?> Read(IEngineeringObject target, int depth)
    {
        var values = new Dictionary<string, object?>(StringComparer.Ordinal)
        {
            ["ObjectType"] = target.GetType().Name,
        };
        foreach (var info in target.GetAttributeInfos())
        {
            if (
                (info.AccessMode & EngineeringAttributeAccessMode.Read) == 0
                || info.Name == "Parent"
            )
            {
                continue;
            }

            try
            {
                values[info.Name] = DefaultsProbePlan.Value(
                    target.GetAttribute(info.Name),
                    nested => Nested(nested, depth)
                );
            }
            catch (Exception exception) when (!IsGone(exception))
            {
                values[info.Name] = new Dictionary<string, object?>
                {
                    ["error"] = exception.Message,
                };
            }
        }

        return values;
    }

    private static object? Nested(object value, int depth) =>
        value is IEngineeringObject part
            ? depth < DefaultsProbePlan.MaximumDepth
                ? Read(part, depth + 1)
                : "(" + value.GetType().Name + ")"
            : value.ToString();

    /// <summary>The scratch screen's VCI export, which names each item's VCI object type.</summary>
    private static void Export(
        HmiScreen screen,
        string name,
        string workFolder,
        HmiDefaultsProbeResult result
    )
    {
        try
        {
            screen
                .Export(Directory.CreateDirectory(Path.Combine(workFolder, "export")), name)
                .ToList();
        }
        catch (Exception exception) when (!IsGone(exception))
        {
            result.Warnings.Add("The scratch screen could not be exported: " + exception.Message);
        }
    }

    private static void Delete(HmiScreen screen, string name, HmiDefaultsProbeResult result)
    {
        try
        {
            screen.Delete();
            result.ScreenDeleted = true;
        }
        catch (Exception exception) when (!IsGone(exception))
        {
            result.Warnings.Add(
                $"The scratch screen '{name}' could not be deleted ({exception.Message}). Delete it in TIA Portal, "
                    + "or close the project without saving."
            );
        }
    }

    /// <summary>HmiScreenItemBaseComposition.Create&lt;T&gt;(string), called by reflection so no item type is declared.</summary>
    private static MethodInfo CreateMethod(HmiScreen screen) =>
        screen
            .ScreenItems.GetType()
            .GetMethods(BindingFlags.Public | BindingFlags.Instance)
            .Single(method =>
                method.Name == "Create"
                && method.IsGenericMethodDefinition
                && method.GetParameters() is { Length: 1 } parameters
                && parameters[0].ParameterType == typeof(string)
            );

    private static object? Invoke(MethodInfo method, object target, string argument)
    {
        try
        {
            return method.Invoke(target, [argument]);
        }
        catch (TargetInvocationException exception) when (exception.InnerException is { } inner)
        {
            ExceptionDispatchInfo.Capture(inner).Throw();
            throw;
        }
    }

    private static bool IsGone(Exception exception) =>
        exception is EngineeringObjectDisposedException or NonRecoverableException;
}
