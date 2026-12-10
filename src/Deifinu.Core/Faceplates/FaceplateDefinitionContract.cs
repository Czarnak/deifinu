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
        ObjectArray(definition, "scriptModules", "scriptModules");
    }

    private static void ValidateElement(JsonElement element, string path)
    {
        Property(element, "type", path + ".type", JsonValueKind.String);
        Property(element, "properties", path + ".properties", JsonValueKind.Object);
        if (
            element.TryGetProperty("elementId", out var id)
            && id.ValueKind != JsonValueKind.String
            && (
                id.ValueKind != JsonValueKind.Number
                || !id.TryGetDouble(out var number)
                || !double.IsInteger(number)
            )
        )
        {
            throw new IOException(
                $"Faceplate definition {path}.elementId must be an integer or string."
            );
        }
        if (Property(element, "dynamics", path + ".dynamics", JsonValueKind.Object) is { } dynamics)
        {
            foreach (var binding in dynamics.EnumerateObject())
            {
                Require(binding.Value, path + ".dynamics." + binding.Name, JsonValueKind.Object);
            }
        }
        ObjectArray(element, "parts", path + ".parts");
    }

    private static void ValidateNamedEntry(JsonElement entry, string path)
    {
        Property(entry, "name", path + ".name", JsonValueKind.String);
        Property(entry, "dataType", path + ".dataType", JsonValueKind.String);
    }

    private static JsonElement? Property(
        JsonElement owner,
        string name,
        string path,
        JsonValueKind kind
    )
    {
        if (!owner.TryGetProperty(name, out var value))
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
