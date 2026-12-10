using System.Text.Json;

namespace Deifinu.Core.Faceplates;

// Matches schema/faceplate-definition.schema.json. The package validates the required identity,
// and unknown decoded extensions remain untouched when copying the original definition bytes.
internal static class FaceplateDefinitionContract
{
    public static void Validate(JsonElement definition)
    {
        if (Property(definition, "faceplate", "faceplate", JsonValueKind.Object) is { } element)
        {
            ValidateElement(element, "faceplate");
        }
        ObjectArray(definition, "screenItems", "screenItems", ValidateElement);
        ObjectArray(definition, "interface", "interface", ValidateNamedEntry);
        ObjectArray(definition, "localTags", "localTags", ValidateNamedEntry);
        ObjectArray(definition, "scriptModules", "scriptModules", ValidateScriptModule);
    }

    private static void ValidateElement(JsonElement element, string path)
    {
        Property(element, "type", path + ".type", JsonValueKind.String);
        Property(element, "properties", path + ".properties", JsonValueKind.Object);
        Integer(element, "elementId", path + ".elementId", allowString: true);
        if (Property(element, "dynamics", path + ".dynamics", JsonValueKind.Object) is { } dynamics)
        {
            foreach (var binding in dynamics.EnumerateObject())
            {
                Require(binding.Value, path + ".dynamics." + binding.Name, JsonValueKind.Object);
            }
        }
        ObjectArray(element, "parts", path + ".parts");
        ObjectOrArray(element, "events", path + ".events", ValidateEvent);
    }

    private static void ValidateNamedEntry(JsonElement entry, string path)
    {
        Property(entry, "name", path + ".name", JsonValueKind.String);
        Property(entry, "dataType", path + ".dataType", JsonValueKind.String);
    }

    private static void ValidateScriptModule(JsonElement module, string path)
    {
        Integer(module, "objectID", path + ".objectID");
        Property(module, "name", path + ".name", JsonValueKind.String);
        Property(module, "scriptType", path + ".scriptType", JsonValueKind.String);
        Property(module, "globalSection", path + ".globalSection", JsonValueKind.String);
        ObjectOrArray(module, "scripts", path + ".scripts", ValidateScript);
    }

    private static void ValidateScript(JsonElement script, string path)
    {
        Integer(script, "elementID", path + ".elementID");
        Property(script, "functionName", path + ".functionName", JsonValueKind.String);
        Property(script, "scriptType", path + ".scriptType", JsonValueKind.String);
        Property(script, "code", path + ".code", JsonValueKind.String);
    }

    private static void ValidateEvent(JsonElement entry, string path)
    {
        Property(entry, "eventName", path + ".eventName", JsonValueKind.String, allowNull: true);
        Property(entry, "eventId", path + ".eventId", JsonValueKind.String, allowNull: true);
        Property(entry, "propertyId", path + ".propertyId", JsonValueKind.String, allowNull: true);
        Property(entry, "eventType", path + ".eventType", JsonValueKind.String, allowNull: true);
        Property(entry, "script", path + ".script", JsonValueKind.String, allowNull: true);
        if (
            Property(
                entry,
                "eventHandler",
                path + ".eventHandler",
                JsonValueKind.Object,
                allowNull: true
            ) is { } handler
        )
        {
            Integer(handler, "objectId", path + ".eventHandler.objectId");
            Integer(handler, "elementId", path + ".eventHandler.elementId");
            Integer(handler, "systemId", path + ".eventHandler.systemId");
            Integer(handler, "flags", path + ".eventHandler.flags");
        }
    }

    private static void Integer(JsonElement owner, string name, string path, bool allowString = false)
    {
        if (!owner.TryGetProperty(name, out var value))
        {
            return;
        }
        if (allowString && value.ValueKind == JsonValueKind.String)
        {
            return;
        }
        if (
            value.ValueKind != JsonValueKind.Number
            || !value.TryGetDouble(out var number)
            || !double.IsInteger(number)
        )
        {
            var expected = allowString ? "an integer or string" : "an integer";
            throw new IOException($"Faceplate definition {path} must be {expected}.");
        }
    }

    private static JsonElement? Property(
        JsonElement owner,
        string name,
        string path,
        JsonValueKind kind,
        bool allowNull = false
    )
    {
        if (
            !owner.TryGetProperty(name, out var value)
            || (allowNull && value.ValueKind == JsonValueKind.Null)
        )
        {
            return null;
        }
        Require(value, path, kind);
        return value;
    }

    private static void ObjectArray(
        JsonElement owner,
        string name,
        string path,
        Action<JsonElement, string>? validate = null
    )
    {
        if (Property(owner, name, path, JsonValueKind.Array) is not { } array)
        {
            return;
        }
        ValidateObjects(array, path, validate);
    }

    private static void ObjectOrArray(
        JsonElement owner,
        string name,
        string path,
        Action<JsonElement, string> validate
    )
    {
        if (!owner.TryGetProperty(name, out var value))
        {
            return;
        }
        switch (value.ValueKind)
        {
            case JsonValueKind.Object:
                validate(value, path);
                break;
            case JsonValueKind.Array:
                ValidateObjects(value, path, validate);
                break;
            default:
                throw new IOException(
                    $"Faceplate definition {path} must be an object or array of objects."
                );
        }
    }

    private static void ValidateObjects(
        JsonElement array,
        string path,
        Action<JsonElement, string>? validate
    )
    {
        var index = 0;
        foreach (var item in array.EnumerateArray())
        {
            var itemPath = $"{path}[{index++}]";
            Require(item, itemPath, JsonValueKind.Object);
            validate?.Invoke(item, itemPath);
        }
    }

    private static void Require(JsonElement value, string path, JsonValueKind kind)
    {
        if (value.ValueKind != kind)
        {
            throw new IOException(
                $"Faceplate definition {path} must have JSON type {kind.ToString().ToLowerInvariant()}."
            );
        }
    }
}
